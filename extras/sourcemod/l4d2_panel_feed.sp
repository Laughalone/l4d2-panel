#pragma semicolon 1
#pragma newdecls required

#include <sourcemod>

#define PLUGIN_VERSION "1.0.3"
#define FEED_LOG_REL   "logs/l4d2_panel_feed.jsonl"
#define MAX_FEED_BYTES 262144
#define KEEP_FEED_LINES 80

#define FEED_DMG_CRUSH (1 << 0)
#define FEED_DMG_BURN  (1 << 3)
#define FEED_DMG_FALL  (1 << 5)
#define FEED_DMG_BLAST (1 << 6)
#define FEED_DMG_DROWN (1 << 14)
#define FEED_DMG_ACID  (1 << 20)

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
ConVar g_cvSiKills;

char g_sFeedPath[PLATFORM_MAX_PATH];
int g_iWriteCount = 0;
StringMap g_smActiveHumans;

public void OnPluginStart()
{
    CreateConVar("l4d2_panel_feed_version", PLUGIN_VERSION, "L4D2 Panel Live Feed 版本", FCVAR_NOTIFY | FCVAR_DONTRECORD);
    g_cvEnable   = CreateConVar("l4d2_panel_feed_enable", "1", "是否啟用文字實況匯出（0=停用, 1=啟用）", FCVAR_NONE, true, 0.0, true, 1.0);
    g_cvChat     = CreateConVar("l4d2_panel_feed_chat", "1", "是否匯出公開聊天（自動略過 ! 與 / 指令）", FCVAR_NONE, true, 0.0, true, 1.0);
    g_cvTeamChat = CreateConVar("l4d2_panel_feed_team_chat", "0", "是否匯出隊伍聊天（預設 0 關閉）", FCVAR_NONE, true, 0.0, true, 1.0);
    g_cvEvents   = CreateConVar("l4d2_panel_feed_events", "1", "是否匯出遊戲戰況事件（Tank、Witch、倒地、治癒、過關等）", FCVAR_NONE, true, 0.0, true, 1.0);
    g_cvSiKills  = CreateConVar("l4d2_panel_feed_si_kills", "1", "是否匯出倖存者擊殺特殊感染者訊息（0=停用, 1=啟用）", FCVAR_NONE, true, 0.0, true, 1.0);

    AutoExecConfig(true, "l4d2_panel_feed");
    BuildPath(Path_SM, g_sFeedPath, sizeof(g_sFeedPath), FEED_LOG_REL);

    g_smActiveHumans = new StringMap();
    for (int i = 1; i <= MaxClients; i++)
    {
        if (IsValidHuman(i))
        {
            char auth[32];
            if (GetClientAuthId(i, AuthId_Steam2, auth, sizeof(auth), false))
            {
                g_smActiveHumans.SetValue(auth, 1);
            }
        }
    }

    HookEvent("player_disconnect", Event_PlayerDisconnect, EventHookMode_Post);
    HookEvent("tank_spawn", Event_TankSpawn, EventHookMode_PostNoCopy);
    HookEvent("tank_killed", Event_TankKilled, EventHookMode_Post);
    HookEvent("witch_spawn", Event_WitchSpawn, EventHookMode_PostNoCopy);
    HookEvent("witch_harasser_set", Event_WitchStartled, EventHookMode_Post);
    HookEvent("witch_killed", Event_WitchKilled, EventHookMode_Post);
    HookEvent("player_incapacitated", Event_PlayerIncap, EventHookMode_Post);
    HookEvent("player_death", Event_PlayerDeath, EventHookMode_Post);
    HookEvent("revive_success", Event_ReviveSuccess, EventHookMode_Post);
    HookEvent("heal_success", Event_HealSuccess, EventHookMode_Post);
    HookEvent("defibrillator_used", Event_DefibUsed, EventHookMode_Post);
    HookEvent("map_transition", Event_MapTransition, EventHookMode_PostNoCopy);
    HookEvent("finale_win", Event_FinaleWin, EventHookMode_PostNoCopy);
    HookEvent("mission_lost", Event_MissionLost, EventHookMode_PostNoCopy);
}

public void OnMapStart()
{
    CreateTimer(90.0, Timer_PruneDisconnectedHumans, _, TIMER_FLAG_NO_MAPCHANGE);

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

public Action Timer_PruneDisconnectedHumans(Handle timer)
{
    if (g_smActiveHumans == null)
    {
        return Plugin_Stop;
    }

    StringMapSnapshot snap = g_smActiveHumans.Snapshot();
    if (snap == null)
    {
        return Plugin_Stop;
    }

    StringMap stillOnline = new StringMap();
    for (int i = 1; i <= MaxClients; i++)
    {
        if (IsValidHuman(i))
        {
            char auth[32];
            if (GetClientAuthId(i, AuthId_Steam2, auth, sizeof(auth), false))
            {
                stillOnline.SetValue(auth, 1);
            }
        }
    }

    char key[32];
    int dummy;
    for (int i = 0; i < snap.Length; i++)
    {
        snap.GetKey(i, key, sizeof(key));
        if (!stillOnline.GetValue(key, dummy))
        {
            g_smActiveHumans.Remove(key);
        }
    }
    delete snap;
    delete stillOnline;
    return Plugin_Stop;
}

public void OnClientPostAdminCheck(int client)
{
    if (!IsValidHuman(client))
    {
        return;
    }

    char auth[32];
    if (GetClientAuthId(client, AuthId_Steam2, auth, sizeof(auth), false))
    {
        int dummy;
        if (g_smActiveHumans != null && g_smActiveHumans.GetValue(auth, dummy))
        {
            return;
        }
        if (g_smActiveHumans != null)
        {
            g_smActiveHumans.SetValue(auth, 1);
        }
    }

    if (!g_cvEnable.BoolValue || !g_cvEvents.BoolValue)
    {
        return;
    }
    char name[64];
    GetClientName(client, name, sizeof(name));
    WriteFeedEvent("join", name, "加入了伺服器");
}

public void Event_PlayerDisconnect(Event event, const char[] name, bool dontBroadcast)
{
    char networkId[32];
    event.GetString("networkid", networkId, sizeof(networkId));
    TrimString(networkId);
    if (networkId[0] == '\0' || StrEqual(networkId, "BOT", false))
    {
        return;
    }

    int client = GetClientOfUserId(event.GetInt("userid"));
    if (client > 0 && IsFakeClient(client))
    {
        return;
    }

    if (g_smActiveHumans != null)
    {
        g_smActiveHumans.Remove(networkId);
    }

    if (!g_cvEnable.BoolValue || !g_cvEvents.BoolValue)
    {
        return;
    }

    char playerName[64];
    event.GetString("name", playerName, sizeof(playerName));
    TrimString(playerName);
    if (playerName[0] == '\0' && client > 0 && client <= MaxClients)
    {
        GetClientName(client, playerName, sizeof(playerName));
        TrimString(playerName);
    }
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
    WriteFeedEvent("tank", "", "Tank 登場了！");
}

public void Event_TankKilled(Event event, const char[] name, bool dontBroadcast)
{
    if (!g_cvEnable.BoolValue || !g_cvEvents.BoolValue)
    {
        return;
    }
    int attacker = GetClientOfUserId(event.GetInt("attacker"));
    if (IsValidSurvivor(attacker))
    {
        char killer[80];
        FormatSurvivorName(attacker, killer, sizeof(killer));
        WriteFeedEvent("tank", killer, "擊殺了 Tank！");
    }
    else
    {
        WriteFeedEvent("tank", "", "Tank 已被擊倒！");
    }
}

public void Event_WitchSpawn(Event event, const char[] name, bool dontBroadcast)
{
    if (!g_cvEnable.BoolValue || !g_cvEvents.BoolValue)
    {
        return;
    }
    WriteFeedEvent("witch", "", "附近出現了 Witch");
}

public void Event_WitchStartled(Event event, const char[] name, bool dontBroadcast)
{
    if (!g_cvEnable.BoolValue || !g_cvEvents.BoolValue)
    {
        return;
    }
    int client = GetClientOfUserId(event.GetInt("userid"));
    if (IsValidSurvivor(client))
    {
        char playerName[80];
        FormatSurvivorName(client, playerName, sizeof(playerName));
        WriteFeedEvent("witch", playerName, "驚動了 Witch！");
    }
}

public void Event_WitchKilled(Event event, const char[] name, bool dontBroadcast)
{
    if (!g_cvEnable.BoolValue || !g_cvEvents.BoolValue)
    {
        return;
    }
    int attacker = GetClientOfUserId(event.GetInt("userid"));
    bool oneshot = event.GetBool("oneshot");
    if (IsValidSurvivor(attacker))
    {
        char killer[80];
        FormatSurvivorName(attacker, killer, sizeof(killer));
        WriteFeedEvent("witch", killer, oneshot ? "一擊秒殺了 Witch！" : "擊殺了 Witch！");
    }
    else
    {
        WriteFeedEvent("witch", "", "Witch 已被擊殺");
    }
}

public void Event_PlayerIncap(Event event, const char[] name, bool dontBroadcast)
{
    if (!g_cvEnable.BoolValue || !g_cvEvents.BoolValue)
    {
        return;
    }
    int victim = GetClientOfUserId(event.GetInt("userid"));
    if (!IsValidSurvivor(victim))
    {
        return;
    }
    int attacker = GetClientOfUserId(event.GetInt("attacker"));
    int attackerEntId = event.GetInt("attackerentid");
    int dmgType = event.GetInt("type");
    char weapon[64];
    event.GetString("weapon", weapon, sizeof(weapon));

    char victimName[80];
    FormatSurvivorName(victim, victimName, sizeof(victimName));

    char reason[96];
    DescribeCause(victim, attacker, attackerEntId, weapon, dmgType, reason, sizeof(reason));

    char text[192];
    if (reason[0] != '\0')
    {
        Format(text, sizeof(text), "倒地了（%s），需要救援！", reason);
    }
    else
    {
        strcopy(text, sizeof(text), "倒地了，需要救援！");
    }
    WriteFeedEvent("combat", victimName, text);
}

public void Event_PlayerDeath(Event event, const char[] name, bool dontBroadcast)
{
    if (!g_cvEnable.BoolValue || !g_cvEvents.BoolValue)
    {
        return;
    }
    int victim = GetClientOfUserId(event.GetInt("userid"));
    if (!IsValidClient(victim))
    {
        return;
    }

    int victimTeam = GetClientTeam(victim);
    int attacker = GetClientOfUserId(event.GetInt("attacker"));

    // 1) 倖存者死亡與死亡原因
    if (victimTeam == 2)
    {
        int attackerEntId = event.GetInt("attackerentid");
        int dmgType = event.GetInt("type");
        char weapon[64];
        event.GetString("weapon", weapon, sizeof(weapon));

        char victimName[80];
        FormatSurvivorName(victim, victimName, sizeof(victimName));

        char reason[96];
        DescribeCause(victim, attacker, attackerEntId, weapon, dmgType, reason, sizeof(reason));

        char text[192];
        if (reason[0] != '\0')
        {
            Format(text, sizeof(text), "陣亡了（%s）", reason);
        }
        else
        {
            strcopy(text, sizeof(text), "陣亡了");
        }
        WriteFeedEvent("combat", victimName, text);
        return;
    }

    // 2) 倖存者殺死特殊感染者（Tank 已有專屬 tank_killed 事件，不重複輸出）
    if (victimTeam == 3 && g_cvSiKills.BoolValue && IsValidSurvivor(attacker))
    {
        int zombieClass = GetEntProp(victim, Prop_Send, "m_zombieClass");
        if (zombieClass == 8)
        {
            return;
        }
        char siName[32];
        GetInfectedClassName(zombieClass, siName, sizeof(siName));
        if (siName[0] == '\0')
        {
            return;
        }

        char killerName[80];
        FormatSurvivorName(attacker, killerName, sizeof(killerName));

        bool headshot = event.GetBool("headshot");
        char text[128];
        Format(text, sizeof(text), headshot ? "爆頭擊殺了 %s" : "擊殺了 %s", siName);
        WriteFeedEvent("combat", killerName, text);
    }
}

public void Event_ReviveSuccess(Event event, const char[] name, bool dontBroadcast)
{
    if (!g_cvEnable.BoolValue || !g_cvEvents.BoolValue)
    {
        return;
    }
    int helper = GetClientOfUserId(event.GetInt("userid"));
    int subject = GetClientOfUserId(event.GetInt("subject"));
    if (!IsValidClient(helper) || !IsValidSurvivor(subject) || helper == subject)
    {
        return;
    }
    bool ledge = event.GetBool("ledge_hang");
    char helperName[80], subjectName[80], text[192];
    FormatSurvivorName(helper, helperName, sizeof(helperName));
    FormatSurvivorName(subject, subjectName, sizeof(subjectName));
    Format(text, sizeof(text), ledge ? "從懸崖邊拉起了 %s" : "扶起了倒地的 %s", subjectName);
    WriteFeedEvent("combat", helperName, text);
}

public void Event_HealSuccess(Event event, const char[] name, bool dontBroadcast)
{
    if (!g_cvEnable.BoolValue || !g_cvEvents.BoolValue)
    {
        return;
    }
    int helper = GetClientOfUserId(event.GetInt("userid"));
    int subject = GetClientOfUserId(event.GetInt("subject"));
    if (!IsValidClient(helper) || !IsValidSurvivor(subject) || helper == subject)
    {
        return;
    }
    char helperName[80], subjectName[80], text[192];
    FormatSurvivorName(helper, helperName, sizeof(helperName));
    FormatSurvivorName(subject, subjectName, sizeof(subjectName));
    Format(text, sizeof(text), "使用醫療包治癒了 %s", subjectName);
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
    if (!IsValidClient(helper) || !IsValidSurvivor(subject))
    {
        return;
    }
    char helperName[80], subjectName[80], text[192];
    FormatSurvivorName(helper, helperName, sizeof(helperName));
    FormatSurvivorName(subject, subjectName, sizeof(subjectName));
    Format(text, sizeof(text), "使用電擊器救回了 %s", subjectName);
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

bool IsValidSurvivor(int client)
{
    return (IsValidClient(client) && GetClientTeam(client) == 2);
}

void FormatSurvivorName(int client, char[] out, int maxlen)
{
    GetClientName(client, out, maxlen);
    TrimString(out);
    if (out[0] == '\0')
    {
        strcopy(out, maxlen, "倖存者");
    }
}

void GetInfectedClassName(int zombieClass, char[] out, int maxlen)
{
    switch (zombieClass)
    {
        case 1: strcopy(out, maxlen, "Smoker");
        case 2: strcopy(out, maxlen, "Boomer");
        case 3: strcopy(out, maxlen, "Hunter");
        case 4: strcopy(out, maxlen, "Spitter");
        case 5: strcopy(out, maxlen, "Jockey");
        case 6: strcopy(out, maxlen, "Charger");
        case 7: strcopy(out, maxlen, "Witch");
        case 8: strcopy(out, maxlen, "Tank");
        default: out[0] = '\0';
    }
}

void DescribeCause(int victim, int attacker, int attackerEntId, const char[] weapon, int dmgType, char[] out, int maxlen)
{
    out[0] = '\0';

    if (IsValidClient(attacker))
    {
        if (attacker == victim)
        {
            if ((dmgType & FEED_DMG_FALL) != 0)
            {
                strcopy(out, maxlen, "高處墜落");
            }
            else if ((dmgType & FEED_DMG_BURN) != 0 || StrContains(weapon, "inferno", false) != -1 || StrContains(weapon, "molotov", false) != -1 || StrContains(weapon, "fire", false) != -1)
            {
                strcopy(out, maxlen, "火焰灼傷");
            }
            else if ((dmgType & FEED_DMG_BLAST) != 0)
            {
                strcopy(out, maxlen, "爆炸");
            }
            else if ((dmgType & FEED_DMG_ACID) != 0 || StrContains(weapon, "insect_swarm", false) != -1)
            {
                strcopy(out, maxlen, "Spitter 酸液");
            }
            else if ((dmgType & FEED_DMG_DROWN) != 0)
            {
                strcopy(out, maxlen, "溺水");
            }
            else
            {
                strcopy(out, maxlen, "自傷");
            }
            return;
        }

        int atkTeam = GetClientTeam(attacker);
        if (atkTeam == 3)
        {
            char siName[32];
            GetInfectedClassName(GetEntProp(attacker, Prop_Send, "m_zombieClass"), siName, sizeof(siName));
            if (siName[0] == '\0')
            {
                strcopy(siName, sizeof(siName), "特殊感染者");
            }
            if (!IsFakeClient(attacker))
            {
                char atkName[64];
                GetClientName(attacker, atkName, sizeof(atkName));
                Format(out, maxlen, "%s（%s）", siName, atkName);
            }
            else
            {
                strcopy(out, maxlen, siName);
            }
            return;
        }

        if (atkTeam == 2)
        {
            char mateName[80];
            FormatSurvivorName(attacker, mateName, sizeof(mateName));
            if ((dmgType & FEED_DMG_BURN) != 0 || StrContains(weapon, "inferno", false) != -1 || StrContains(weapon, "molotov", false) != -1)
            {
                Format(out, maxlen, "隊友 %s 火焰誤傷", mateName);
            }
            else
            {
                Format(out, maxlen, "隊友 %s 誤傷", mateName);
            }
            return;
        }
    }

    if (attackerEntId > MaxClients && IsValidEntity(attackerEntId))
    {
        char cls[64];
        if (GetEntityClassname(attackerEntId, cls, sizeof(cls)))
        {
            if (StrEqual(cls, "infected", false))
            {
                strcopy(out, maxlen, "普通感染者");
                return;
            }
            if (StrEqual(cls, "witch", false))
            {
                strcopy(out, maxlen, "Witch");
                return;
            }
            if (StrEqual(cls, "insect_swarm", false))
            {
                strcopy(out, maxlen, "Spitter 酸液");
                return;
            }
            if (StrEqual(cls, "inferno", false) || StrEqual(cls, "entityflame", false) || StrEqual(cls, "fire_cracker_blast", false))
            {
                strcopy(out, maxlen, "火焰");
                return;
            }
            if (StrEqual(cls, "pipe_bomb_projectile", false) || StrEqual(cls, "prop_fuel_barrel", false) || StrEqual(cls, "gascan", false) || StrEqual(cls, "oxygentank", false) || StrEqual(cls, "propanetank", false))
            {
                strcopy(out, maxlen, "爆炸");
                return;
            }
            if (StrContains(cls, "trigger_hurt", false) != -1)
            {
                strcopy(out, maxlen, "環境傷害");
                return;
            }
            if (StrContains(cls, "prop_physics", false) != -1 || StrContains(cls, "prop_car", false) != -1)
            {
                strcopy(out, maxlen, "飛來物體撞擊");
                return;
            }
        }
    }

    if (weapon[0] != '\0')
    {
        if (StrEqual(weapon, "infected", false))
        {
            strcopy(out, maxlen, "普通感染者");
            return;
        }
        if (StrEqual(weapon, "witch", false))
        {
            strcopy(out, maxlen, "Witch");
            return;
        }
        if (StrEqual(weapon, "insect_swarm", false) || StrContains(weapon, "spitter", false) != -1)
        {
            strcopy(out, maxlen, "Spitter 酸液");
            return;
        }
        if (StrContains(weapon, "inferno", false) != -1 || StrContains(weapon, "molotov", false) != -1 || StrContains(weapon, "entityflame", false) != -1)
        {
            strcopy(out, maxlen, "火焰");
            return;
        }
        if (StrContains(weapon, "tank", false) != -1)
        {
            strcopy(out, maxlen, "Tank");
            return;
        }
    }

    if ((dmgType & FEED_DMG_FALL) != 0)
    {
        strcopy(out, maxlen, "高處墜落");
    }
    else if ((dmgType & FEED_DMG_DROWN) != 0)
    {
        strcopy(out, maxlen, "溺水");
    }
    else if ((dmgType & FEED_DMG_BURN) != 0)
    {
        strcopy(out, maxlen, "火焰");
    }
    else if ((dmgType & FEED_DMG_BLAST) != 0)
    {
        strcopy(out, maxlen, "爆炸");
    }
    else if ((dmgType & FEED_DMG_ACID) != 0)
    {
        strcopy(out, maxlen, "Spitter 酸液");
    }
    else if ((dmgType & FEED_DMG_CRUSH) != 0)
    {
        strcopy(out, maxlen, "重物壓傷");
    }
    else if (StrEqual(weapon, "world", false) || StrEqual(weapon, "worldspawn", false))
    {
        strcopy(out, maxlen, "環境傷害");
    }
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
