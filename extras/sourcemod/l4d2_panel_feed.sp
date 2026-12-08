#pragma semicolon 1
#pragma newdecls required

#include <sourcemod>

#define PLUGIN_VERSION "1.0.1"
#define FEED_LOG_REL   "logs/l4d2_panel_feed.jsonl"
#define MAX_FEED_BYTES 262144
#define KEEP_FEED_LINES 80

public Plugin myinfo =
{
    name        = "[L4D2] Panel Live Feed Exporter",
    author      = "L4D2 Server Panel",
    description = "Exports clean chat messages and gameplay events to JSONL for the web panel public feed.",
    version     = PLUGIN_VERSION,
    url         = "https://github.com/Laughalone/l4d2-panel/blob/main/extras/sourcemod/l4d2_panel_feed.sp"
};

ConVar g_cvEnable;
ConVar g_cvChat;
ConVar g_cvTeamChat;
ConVar g_cvEvents;

char g_sFeedPath[PLATFORM_MAX_PATH];
int g_iWriteCount = 0;
bool g_bHumanConnected[MAXPLAYERS + 1];

public void OnPluginStart()
{
    CreateConVar("l4d2_panel_feed_version", PLUGIN_VERSION, "L4D2 Panel Live Feed 版本", FCVAR_NOTIFY | FCVAR_DONTRECORD);
    g_cvEnable   = CreateConVar("l4d2_panel_feed_enable", "1", "是否啟用文字實況匯出（0=停用, 1=啟用）", FCVAR_NONE, true, 0.0, true, 1.0);
    g_cvChat     = CreateConVar("l4d2_panel_feed_chat", "1", "是否匯出公開聊天（自動略過 ! 與 / 指令）", FCVAR_NONE, true, 0.0, true, 1.0);
    g_cvTeamChat = CreateConVar("l4d2_panel_feed_team_chat", "0", "是否匯出隊伍聊天（預設 0 關閉）", FCVAR_NONE, true, 0.0, true, 1.0);
    g_cvEvents   = CreateConVar("l4d2_panel_feed_events", "1", "是否匯出遊戲戰況事件（Tank、Witch、倒地、過關等）", FCVAR_NONE, true, 0.0, true, 1.0);

    AutoExecConfig(true, "l4d2_panel_feed");
    BuildPath(Path_SM, g_sFeedPath, sizeof(g_sFeedPath), FEED_LOG_REL);

    for (int i = 1; i <= MaxClients; i++)
    {
        g_bHumanConnected[i] = IsValidHuman(i);
    }

    HookEvent("tank_spawn", Event_TankSpawn, EventHookMode_PostNoCopy);
    HookEvent("tank_killed", Event_TankKilled, EventHookMode_Post);
    HookEvent("witch_spawn", Event_WitchSpawn, EventHookMode_PostNoCopy);
    HookEvent("witch_harasser_set", Event_WitchStartled, EventHookMode_Post);
    HookEvent("player_incapacitated", Event_PlayerIncap, EventHookMode_Post);
    HookEvent("player_death", Event_PlayerDeath, EventHookMode_Post);
    HookEvent("revive_success", Event_ReviveSuccess, EventHookMode_Post);
    HookEvent("defibrillator_used", Event_DefibUsed, EventHookMode_Post);
    HookEvent("map_transition", Event_MapTransition, EventHookMode_PostNoCopy);
    HookEvent("finale_win", Event_FinaleWin, EventHookMode_PostNoCopy);
    HookEvent("mission_lost", Event_MissionLost, EventHookMode_PostNoCopy);
}

public void OnMapStart()
{
    if (!g_cvEnable.BoolValue || !g_cvEvents.BoolValue)
    {
        return;
    }
    char mapName[128];
    GetCurrentMap(mapName, sizeof(mapName));
    char text[192];
    Format(text, sizeof(text), "章節開始：%s", mapName);
    WriteFeedEvent("map", "", text);
}

public void OnClientPutInServer(int client)
{
    if (!IsValidHuman(client))
    {
        return;
    }
    g_bHumanConnected[client] = true;

    if (!g_cvEnable.BoolValue || !g_cvEvents.BoolValue)
    {
        return;
    }
    char name[64];
    GetClientName(client, name, sizeof(name));
    WriteFeedEvent("join", name, "加入了伺服器");
}

public void OnClientDisconnect(int client)
{
    if (client <= 0 || client > MaxClients)
    {
        return;
    }
    bool wasHuman = g_bHumanConnected[client];
    g_bHumanConnected[client] = false;

    if (!wasHuman || IsFakeClient(client))
    {
        return;
    }
    if (!g_cvEnable.BoolValue || !g_cvEvents.BoolValue)
    {
        return;
    }
    char playerName[64];
    GetClientName(client, playerName, sizeof(playerName));
    TrimString(playerName);
    if (playerName[0] == '\0')
    {
        return;
    }
    WriteFeedEvent("leave", playerName, "離開了伺服器");
}

public void OnClientSayCommand_Post(int client, const char[] command, const char[] sArgs)
{
    if (!g_cvEnable.BoolValue || !g_cvChat.BoolValue)
    {
        return;
    }
    if (!IsValidHuman(client))
    {
        return;
    }
    bool isTeam = StrEqual(command, "say_team", false);
    if (isTeam && !g_cvTeamChat.BoolValue)
    {
        return;
    }

    char msg[240];
    strcopy(msg, sizeof(msg), sArgs);
    TrimString(msg);
    StripQuotes(msg);
    TrimString(msg);

    if (msg[0] == '\0' || msg[0] == '!' || msg[0] == '/')
    {
        return;
    }

    char name[64];
    GetClientName(client, name, sizeof(name));
    WriteFeedEvent("chat", name, msg);
}

public void Event_TankSpawn(Event event, const char[] name, bool dontBroadcast)
{
    if (!g_cvEnable.BoolValue || !g_cvEvents.BoolValue)
    {
        return;
    }
    WriteFeedEvent("boss", "", "Tank 登場了！");
}

public void Event_TankKilled(Event event, const char[] name, bool dontBroadcast)
{
    if (!g_cvEnable.BoolValue || !g_cvEvents.BoolValue)
    {
        return;
    }
    int attacker = GetClientOfUserId(event.GetInt("attacker"));
    if (IsValidHuman(attacker))
    {
        char killer[64];
        GetClientName(attacker, killer, sizeof(killer));
        WriteFeedEvent("boss", killer, "擊殺了 Tank！");
    }
    else
    {
        WriteFeedEvent("boss", "", "Tank 已被擊倒！");
    }
}

public void Event_WitchSpawn(Event event, const char[] name, bool dontBroadcast)
{
    if (!g_cvEnable.BoolValue || !g_cvEvents.BoolValue)
    {
        return;
    }
    WriteFeedEvent("boss", "", "附近出現了 Witch");
}

public void Event_WitchStartled(Event event, const char[] name, bool dontBroadcast)
{
    if (!g_cvEnable.BoolValue || !g_cvEvents.BoolValue)
    {
        return;
    }
    int client = GetClientOfUserId(event.GetInt("userid"));
    if (IsValidHuman(client))
    {
        char playerName[64];
        GetClientName(client, playerName, sizeof(playerName));
        WriteFeedEvent("boss", playerName, "驚動了 Witch！");
    }
}

public void Event_PlayerIncap(Event event, const char[] name, bool dontBroadcast)
{
    if (!g_cvEnable.BoolValue || !g_cvEvents.BoolValue)
    {
        return;
    }
    int victim = GetClientOfUserId(event.GetInt("userid"));
    if (!IsValidHuman(victim) || GetClientTeam(victim) != 2)
    {
        return;
    }
    char victimName[64];
    GetClientName(victim, victimName, sizeof(victimName));
    WriteFeedEvent("combat", victimName, "倒地了，需要救援！");
}

public void Event_PlayerDeath(Event event, const char[] name, bool dontBroadcast)
{
    if (!g_cvEnable.BoolValue || !g_cvEvents.BoolValue)
    {
        return;
    }
    int victim = GetClientOfUserId(event.GetInt("userid"));
    if (!IsValidHuman(victim) || GetClientTeam(victim) != 2)
    {
        return;
    }
    char victimName[64];
    GetClientName(victim, victimName, sizeof(victimName));
    WriteFeedEvent("combat", victimName, "陣亡了");
}

public void Event_ReviveSuccess(Event event, const char[] name, bool dontBroadcast)
{
    if (!g_cvEnable.BoolValue || !g_cvEvents.BoolValue)
    {
        return;
    }
    int helper = GetClientOfUserId(event.GetInt("userid"));
    int subject = GetClientOfUserId(event.GetInt("subject"));
    if (!IsValidClient(helper) || !IsValidHuman(subject) || helper == subject)
    {
        return;
    }
    char helperName[64], subjectName[64], text[160];
    GetClientName(helper, helperName, sizeof(helperName));
    GetClientName(subject, subjectName, sizeof(subjectName));
    Format(text, sizeof(text), "扶起了 %s", subjectName);
    WriteFeedEvent("combat", helperName, text);
}

public void Event_DefibUsed(Event event, const char[] name, bool dontBroadcast)
{
    if (!g_cvEnable.BoolValue || !g_cvEvents.BoolValue)
    {
        return;
    }
    int helper = GetClientOfUserId(event.GetInt("userid"));
    int subject = GetClientOfUserId(event.GetInt("subject"));
    if (!IsValidClient(helper) || !IsValidHuman(subject))
    {
        return;
    }
    char helperName[64], subjectName[64], text[160];
    GetClientName(helper, helperName, sizeof(helperName));
    GetClientName(subject, subjectName, sizeof(subjectName));
    Format(text, sizeof(text), "使用電擊器復活了 %s", subjectName);
    WriteFeedEvent("combat", helperName, text);
}

public void Event_MapTransition(Event event, const char[] name, bool dontBroadcast)
{
    if (!g_cvEnable.BoolValue || !g_cvEvents.BoolValue)
    {
        return;
    }
    WriteFeedEvent("map", "", "倖存者全員進入安全室，前往下一關！");
}

public void Event_FinaleWin(Event event, const char[] name, bool dontBroadcast)
{
    if (!g_cvEnable.BoolValue || !g_cvEvents.BoolValue)
    {
        return;
    }
    WriteFeedEvent("map", "", "戰役通關！救援成功！");
}

public void Event_MissionLost(Event event, const char[] name, bool dontBroadcast)
{
    if (!g_cvEnable.BoolValue || !g_cvEvents.BoolValue)
    {
        return;
    }
    WriteFeedEvent("combat", "", "全隊團滅，重新挑戰本關");
}

bool IsValidClient(int client)
{
    return (client > 0 && client <= MaxClients && IsClientInGame(client));
}

bool IsValidHuman(int client)
{
    return (IsValidClient(client) && !IsFakeClient(client));
}

void EscapeJsonString(const char[] input, char[] output, int maxlen)
{
    int o = 0;
    int len = strlen(input);
    for (int i = 0; i < len && o < maxlen - 2; i++)
    {
        int c = input[i] & 0xFF;
        if (c == '"' || c == '\\')
        {
            if (o + 2 >= maxlen) break;
            output[o++] = '\\';
            output[o++] = view_as<char>(c);
        }
        else if (c == '\r' || c == '\n' || c == '\t')
        {
            output[o++] = ' ';
        }
        else if (c < 0x20)
        {
            continue;
        }
        else
        {
            output[o++] = view_as<char>(c);
        }
    }
    output[o] = '\0';
}

void WriteFeedEvent(const char[] type, const char[] actor, const char[] text)
{
    char safeActor[160];
    char safeText[512];
    EscapeJsonString(actor, safeActor, sizeof(safeActor));
    EscapeJsonString(text, safeText, sizeof(safeText));

    File f = OpenFile(g_sFeedPath, "a");
    if (f == null)
    {
        return;
    }
    f.WriteLine("{\"ts\":%d,\"type\":\"%s\",\"actor\":\"%s\",\"text\":\"%s\"}", GetTime(), type, safeActor, safeText);
    delete f;

    g_iWriteCount++;
    if (g_iWriteCount >= 30)
    {
        g_iWriteCount = 0;
        TrimFeedFileIfNeeded();
    }
}

void TrimFeedFileIfNeeded()
{
    int size = FileSize(g_sFeedPath);
    if (size <= MAX_FEED_BYTES)
    {
        return;
    }

    ArrayList lines = new ArrayList(ByteCountToCells(768));
    File rf = OpenFile(g_sFeedPath, "r");
    if (rf != null)
    {
        char buf[768];
        while (!rf.EndOfFile() && rf.ReadLine(buf, sizeof(buf)))
        {
            TrimString(buf);
            if (buf[0] != '\0')
            {
                lines.PushString(buf);
            }
        }
        delete rf;
    }

    int total = lines.Length;
    int start = (total > KEEP_FEED_LINES) ? (total - KEEP_FEED_LINES) : 0;
    File wf = OpenFile(g_sFeedPath, "w");
    if (wf != null)
    {
        char line[768];
        for (int i = start; i < total; i++)
        {
            lines.GetString(i, line, sizeof(line));
            wf.WriteLine("%s", line);
        }
        delete wf;
    }
    delete lines;
}
