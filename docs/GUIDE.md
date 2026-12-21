# L4D2 指揮面板

Left 4 Dead 2 專用伺服器（SourceMod）的自架網頁管理面板。它跑在伺服器同一台 Windows 11 上，用瀏覽器管理插件、設定檔、日誌與 RCON。

總覽可以啟動 `srcds.exe`，也可以用 RCON `quit` 停止它。在 Windows 上啟動會透過 `cmd /c start` 開一個新的主控台視窗（與捷徑相同），不用 `DETACHED_PROCESS`，關掉面板後遊戲仍繼續跑。啟動後會再確認約 8 秒；若行程立刻結束，畫面會顯示失敗。啟動參數存在 `data\launch.json`。

登入後若總覽的「開機自動啟動伺服器」是開的（預設開），面板會用已存參數自動啟動 srcds。每個 Windows 開機時段只做一次：先等預設 20 秒讓網路起來，並記住這次開機時間。同一個開機期間只是重開面板（例如蓋過程式檔）不會再啟動。若 srcds 已在跑，會略過並寫進稽核（使用者為 `system`）。開關與延遲存在 `data\autostart.json`。

「停止伺服器」是 RCON `quit`。若行程當掉、沒有反應，可用「強制結束伺服器」：必須再輸入面板密碼（錯誤會算進登入鎖定）。它只會 `taskkill /PID /T /F` 路徑與設定檔裡 `srcds.exe` 相同的行程，並盡量只結束佔用啟動連接埠的那一個，不會用檔名一次砍掉所有 srcds。`srcds.exe` 的路徑來自設定檔，網頁不能改。主控台仍然拒絕直接輸入 `quit`。面板只管理這台伺服器的 srcds 行程。

## 需求

- Windows 11
- 已安裝的 Node.js v24（npm 11）。不需要 Python、Docker 或 Visual Studio 編譯工具。
- 依賴都是純 JavaScript。
- 遊戲目錄是 Git 存放庫時，才能使用拉取、提交與推送。推送會沿用這台電腦已經設定好的 Git 認證。

預設路徑（都可在 `config.json` 改）：

| 項目 | 路徑 |
| --- | --- |
| 面板安裝位置 | `D:\l4d2-panel` |
| 伺服器根目錄 | `D:\l4d2_server_steamcmd` |
| 遊戲目錄 | `D:\l4d2_server_steamcmd\left4dead2` |
| srcds.exe | `D:\l4d2_server_steamcmd\srcds.exe`（`server.srcds` 留空時） |
| RCON | `127.0.0.1:27015` |
| 面板 HTTPS | `0.0.0.0:8443` |

## 安裝

在命令提示字元：

```bat
cd /d D:\l4d2-panel
npm install
copy config.example.json config.json
copy .env.example .env
notepad config.json
```

PowerShell：

```powershell
Set-Location D:\l4d2-panel
npm install
Copy-Item config.example.json config.json
Copy-Item .env.example .env
notepad config.json
```

`config.json` 與 `.env` 不會被 Git 追蹤。範例檔可以提交。

## 必須自己設定的項目

1. **`server.root` 與 `server.gameDir`**  
   若伺服器不在範例路徑，改成實際位置。路徑可寫成 `D:\\l4d2_server_steamcmd` 或 `D:/l4d2_server_steamcmd`。

2. **srcds 路徑（通常不用改）**  
   `server.srcds` 留空時，使用 `<server.root>\\srcds.exe`。既有的 `config.json` 沒有這個鍵也一樣。網頁不能改路徑。

3. **RCON**  
   - `server.rcon.host` / `server.rcon.port`：遊戲聽的位址，預設 `127.0.0.1:27015`。  
   - 密碼二擇一：  
     - 在 `config.json` 的 `server.rcon.password` 填密碼，或在 `.env` 設 `PANEL_RCON_PASSWORD=`。  
     - 或把密碼留空，並保持 `autoReadFromServerCfg` 為 `true`。面板會讀 `left4dead2\cfg\server.cfg` 裡最後一個未註解的 `rcon_password`，也接受 `sm_cvar rcon_password` 與 `sm_acvar rcon_password`。  
   - 環境變數與 `.env` 會覆寫 `config.json`。已存在的環境變數優先於 `.env`。

4. **管理員密碼**（沒有預設密碼，沒設定就無法登入）

   ```bat
   npm run set-password -- admin
   ```

   接著輸入兩次密碼。密碼至少 10 個字元，不要跟帳號相同，也不要寫在命令列。  
   也可以從管道傳入一行（適合你自己寫的安裝腳本，不要把密碼留在命令紀錄）。互動輸入比較不會把多餘空白算進密碼。PowerShell：

   ```powershell
   "你的長密碼" | npm run set-password -- admin
   ```

   再執行一次可以改密碼並清除「首次登入必須變更密碼」旗標。換成別的帳號名稱會新增另一個**擁有者（`owner`）**帳號；對既有的操作員帳號執行時，會保留原本角色。帳號只允許英數、`.`、`_`、`-`。

5. **Git 身分（只有要在面板裡提交時才需要）**

   ```bat
   git config --global user.name "你的名字"
   git config --global user.email "you@example.com"
   ```

   推送使用 `git push origin HEAD`，且設定 `GIT_TERMINAL_PROMPT=0`。沒有憑證時會直接失敗，不會卡住等輸入。請先在這台電腦用 Git Credential Manager 或 SSH 登入過 GitHub。

6. **真正的 TLS 憑證（可選）**  
   沒有填 `tls.cert` 與 `tls.key` 時，第一次啟動會在 `data\certs\` 產生自簽憑證。瀏覽器會警告，這在區網可以接受。若你有正式憑證，把路徑填進 `tls.cert` 與 `tls.key`（或 `PANEL_TLS_CERT` / `PANEL_TLS_KEY`）。

其他可調項目：監聽位址 `host`（預設 `0.0.0.0`）、連接埠 `port`（預設 `8443`）、編輯器允許的根目錄 `editorRoots`、插件與編譯器相對路徑 `paths`、工作階段時數、登入鎖定次數。

## 啟動

```bat
npm start
```

或雙擊 / 執行：

```bat
start-panel.cmd
```

```powershell
powershell -ExecutionPolicy Bypass -File .\start-panel.ps1
```

看到類似這行就可以連：

```text
L4D2 面板已啟動：https://127.0.0.1:8443
```

從區網其他裝置連時，用這台電腦的 IP，例如 `https://127.0.0.1:8443`。自簽憑證要在瀏覽器按繼續。

關掉這個命令視窗就會停掉面板。遊戲伺服器不受影響。

## 開機自動執行（不需要系統管理員）

遊戲是在你的互動工作階段跑，面板也建議登入後啟動。

### 工作排程器（建議）

```powershell
powershell -ExecutionPolicy Bypass -File D:\l4d2-panel\scripts\register-logon-task.ps1
```

這會為目前使用者註冊「登入時」工作 `L4D2Panel`，不要求最高權限。它執行 `node scripts\run-visible.js`（會把視窗標成顯示，再跑 `src\index.js`）。取消：

```powershell
Unregister-ScheduledTask -TaskName L4D2Panel -Confirm:$false
```

### 啟動資料夾

1. 若面板不在 `D:\l4d2-panel`，用記事本打開 `start-panel-hidden.vbs`，改掉裡面的 `D:\l4d2-panel`。
2. 按 `Win+R`，輸入 `shell:startup`。
3. 把 `start-panel-hidden.vbs` **複製**到那個資料夾。  
   腳本若放在面板目錄裡直接執行，會用腳本自己的位置；複製到啟動資料夾後，才會用檔案裡的 `D:\l4d2-panel`。
4. 視窗會隱藏。輸出寫在 `D:\l4d2-panel\data\panel-stdout.log`。

## 以服務執行（需要系統管理員）

Windows 的 `sc.exe` 不能直接把 `node.exe` 當服務。有系統管理員時可用 [NSSM](https://nssm.cc/)：

```bat
nssm install L4D2Panel "C:\Program Files\nodejs\node.exe" "D:\l4d2-panel\src\index.js"
nssm set L4D2Panel AppDirectory "D:\l4d2-panel"
nssm start L4D2Panel
```

服務帳號必須讀得到遊戲目錄，也要有你的 Git 認證（若要推送）。家用這台機器以「登入時啟動」較符合桌面登入後再跑面板的使用方式。

## 防火牆

下面這行**程式不會執行**。若你要從區網或透過路由器轉 port 8443 連進來，請自行用系統管理員命令提示字元執行：

```bat
netsh advfirewall firewall add rule name="L4D2 Panel HTTPS" dir=in action=allow protocol=TCP localport=8443
```

移除：

```bat
netsh advfirewall firewall delete rule name="L4D2 Panel HTTPS"
```

路由器連接埠轉發請指到這台電腦的 TCP 8443。面板沒有放在反向代理後面，請不要依賴 `X-Forwarded-For`。

## 功能

- **公開首頁**：`/` 無需登入即可檢視伺服器主機名稱、目前地圖、線上人數、上線／離線狀態與玩家清單（僅顯示人類玩家的名稱、延遲與連線時間，不顯示 Bot，不暴露 Steam ID、IP 或 RCON 資訊）。狀態由伺服器端背景輪詢並快取，所有訪客與管理總覽共用同一份快取；輪詢間隔可於 `config.json` 的 `status.pollSeconds` 設定（預設 15 秒，允許 3–120 秒），前端（公開頁與管理總覽）皆跟隨伺服器排程更新。公開頁面的「重新整理」只會重讀快取，不會增加 RCON 查詢；管理總覽的「重新整理」可強制立即執行一次 RCON `status` 查詢並重設排程（全域每 2 秒最多一次）。右上角提供「管理員登入」入口，其餘所有管理功能皆需登入後才可使用。
- **總覽**：RCON `status`（伺服器名稱、地圖、玩家）、人類玩家踢出／封禁（優先使用 SourceMod `sm_kick` / `sm_ban`，若無 `basecommands.smx` / `basebans.smx` 則回退 `kickid` / `banid` + `writeid`，支援選填原因與封禁時間並寫入稽核，Bot 不顯示操作按鈕）、更換地圖、啟動／停止專用伺服器、快捷命令（「插件清單」`sm plugins list`、「SourceMod 版本」`sm version`、「Metamod 版本」`meta version`、「Metamod 插件清單」`meta list`、「擴充模組清單」`sm exts list`，滑鼠懸停按鈕可檢視原始指令），以及指令歷史的 RCON 主控台。主控台拒絕 `quit`、`exit`、`_restart`、`crash`、`shutdown`；停止請用「停止伺服器」（確認後送出 RCON `quit`）。右上角提供「離開後台」按鈕返回公開首頁。
- **更換地圖**：地圖清單優先透過 RCON `maps *` 向伺服器查詢（包含 VPK 內的官方與自訂地圖），快取於記憶體 10 分鐘；點選「重新整理地圖清單」可強制重查（最短間隔 5 秒，避免頻繁查詢）。清單依序分組為官方戰役 C1–C14（繁體中文戰役與章節名稱取自 Left 4 Dead 2 官方繁體中文語系檔，收錄於 `src\official-maps.zh-TW.json`，並同時顯示小字地圖代碼與提示）、「官方其他（開發／測試）」（預設摺疊）與「其他 / 自訂」；搜尋框可同時比對中文名稱、戰役名稱與地圖代碼，換圖確認視窗會一併顯示名稱與代碼。換圖時優先透過 RCON 送出 `sm_changelevel`（Lux 的 l4d2_changelevel 插件，可避免原生 `changelevel`／`sm_map` 的資源洩漏）；面板會以 `sm plugins list`（必要時再用 `sm cmds l4d2_changelevel`）探測 `l4d2_changelevel` 與 `l4d2_fix_changelevel` 是否載入並快取結果，失敗或定期再檢查。若未安裝 `l4d2_changelevel`，會改送原生 `changelevel`，並在更換地圖區塊顯示警告與安裝建議（含下載連結）。`l4d2_fix_changelevel`（需 left4dhooks）不是前者的必要依賴，但建議一併安裝，尤其在走原生換圖時；未安裝會顯示較溫和的說明與 GitHub 連結。兩個插件都載入時會顯示就緒狀態。若插件回覆找不到地圖，會把錯誤顯示給使用者。稽核紀錄會記下實際使用的指令。若 RCON 無法連線或回傳空清單：有舊快取時會標示警告並顯示上次快取；無快取時自動回退為掃描 `left4dead2\maps\` 內的 `.bsp` 並補齊全部 57 張官方地圖，同時標示「檔案掃描（離線備援）」。
- **啟動參數（僅擁有者可修改）**：以單一命令列欄位管理傳給 `srcds.exe` 的完整參數，預設為 `srcds.exe -console -game "left4dead2" -maxplayers 31 +map "c2m1_highway" -port 27015 +exec server.cfg +exec ban.cfg +log on +sv_lan 0 -tickrate 64 -stringtables`（可省略開頭的 `srcds.exe`，舊版結構化 `data\launch.json` 載入時會自動遷移）。按「儲存啟動參數」只會記住參數，下次按「啟動伺服器」或「重啟伺服器」，或開機自動啟動時才會套用。**只有擁有者（`owner`）可修改啟動參數與開機自動啟動設定**；操作員（`operator`）僅能唯讀檢視（`rcon_password`、`sv_password`、`password` 等密碼參數會自動遮蔽為 `***`），嘗試儲存或於啟動時夾帶不同啟動參數會回傳 `403 FORBIDDEN` 並記錄於稽核 `launch.denied`。操作員仍可使用「啟動伺服器／重啟伺服器」（一律以已儲存的設定啟動，不覆寫參數）、「停止伺服器」與「強制結束伺服器」。伺服器未在執行時按鈕顯示「啟動伺服器」；執行中則顯示「重啟伺服器」，會先正常停止（RCON `quit`），若逾時沒停掉就強制結束這台伺服器的 `srcds` 行程再啟動。啟動前若偵測到行程已在跑，不會再開第二個實例。若 `srcds.exe` 已在執行，或 `-port` 指定的連接埠已有人在聽，啟動會被拒絕。工作目錄是 `server.root`。
- **開機自動啟動（僅擁有者可修改）**：預設開啟（「開機自動啟動伺服器」），按「儲存開機自動啟動設定」套用（操作員介面為唯讀且不顯示儲存按鈕）。電腦開機並登入桌面後只會自動啟動一次伺服器，之後若只是重開面板（例如更新）不會再啟動；延遲秒數（0 到 180 秒）用來等待網路就緒。上次結果會顯示在啟動卡片上。另外可開啟「異常停止時自動重啟」（預設開啟，僅擁有者可改）：若伺服器在面板以外被關閉或自己掛掉，面板會在數秒後用已儲存參數自動啟動；從面板停止、強制結束或重啟則不會觸發。10 分鐘內最多自動重啟 3 次，超過會暫停並顯示警告。此監控只在面板程式執行中有效。
- **插件**：以 `plugins\` 與 `plugins\disabled\` 中（支援最多 3 層子資料夾，自動略過 `disabled`、`compiler_logs` 與符號連結）的 `.smx` 為主列表（啟用中優先），自動比對 `scripting\` 下（略過 `include\` 與 `compiled\`）的同名 `.sp` 並標示「有源碼」或「無源碼」，列表同時顯示從 `Plugin myinfo` 解析出的「作者」與「版本」、以及與設定檔比對後的「設定檔未同步」／「比對不確定」狀態徽章（依檔案、include 與設定檔的修改時間與大小快取，並支援搜尋框與「只顯示設定檔未同步」篩選），未對應插件的 `.sp` 收納於下方折疊區。每個已啟用插件提供「重載」（RCON `sm plugins reload`）與「停用」（先 `unload` 再移入 `disabled`），已停用插件提供「啟用」（先移回 `plugins` 再 `load`），並顯示指令與 RCON 輸出。點選插件會從右側開啟抽屜式詳情面板（可按「關閉」、點選遮罩或按 `Esc` 關閉），於「基本資訊」、「原始碼」、「設定檔」、「其他設定檔」與「翻譯檔」之間切換：檢視 `myinfo` 與檔案狀態、線上編輯 `.sp`、編譯至 `data\staging`、確認後發佈至 `plugins`（可選 RCON `sm plugins reload`）、僅提交並推送該 `.sp` 至 GitHub、解析 `AutoExecConfig` 後表格式編輯 `.cfg`（可選透過 RCON 即時套用）與「與原始碼同步」參數（新增缺少的 cvar、移除已廢棄項目或直接由源碼建立設定檔）、連結並檢視／編輯插件位於 `data\`、`configs\` 與 `cfg\` 目錄內的其他設定檔，以及依語言檢視與編輯插件的 SourceMod 翻譯檔。備份還原與 Git 狀態／快轉拉取區塊置於插件列表下方（Git 位於最底端）。
- **工作坊地圖／VPK**：管理 `left4dead2\addons\` 與 `left4dead2\addons\disabled\` 內的自訂地圖與 VPK。擁有者與操作員皆可輸入 Steam 工作坊網址或 ID 下載新地圖、批次檢查工作坊更新、單項或全部更新、啟用／停用與手動連結／取消連結工作坊；**刪除 VPK 與檢視／修改 steamcmd 路徑設定僅限擁有者**。所有操作均寫入稽核並於變更後自動使地圖清單快取失效。
- **檔案**：可瀏覽整個 `left4dead2` 遊戲目錄樹（既有設定檔只列出舊版 `editorRoots` 也可直接瀏覽整個遊戲目錄），自動封鎖 `.git` 與符號連結／目錄連接點跳脫。文字類檔案（`.cfg`、`.txt`、`.ini`、`.vdf`、`.kv`、`.nut`、`.sp`、`.inc`、`.json`、`.xml`、`.yml`、`.md`、`.log`、`.cfg.bak` 等，以及無副檔名的純文字檔）在大小上限（預設 1.5 MB）內可直接開啟；非 UTF-8 編碼採唯讀檢視；二進位、不支援類型或過大的檔案僅顯示基本資訊（大小、修改時間），不會直接開啟或報錯。**僅擁有者（`owner`）可修改檔案與推送到遠端**，操作員（`operator`）僅能唯讀瀏覽（嘗試儲存、預覽差異或推送會回傳 `403 FORBIDDEN` 並記錄於稽核 `file.denied`）。儲存前顯示差異、先備份，並可選擇 `git commit` 這一個檔案；**推送是獨立按鈕**，不會在儲存時一起執行。
- **日誌**：分為「伺服器」（`logs\` 與 `console.log`，若存在）與「SourceMod」（`addons\sourcemod\logs\`）兩組，依最後修改時間由新到舊排列，可檢視尾端與自動更新。面板會自動刪除這兩個目錄下超過 `logs.retentionDays` 天（預設 180，設為 0 停用）的 `*.log`／`*.txt`（不遞迴子資料夾，也不刪除 `console.log`），並寫入稽核。
- **HTTPS 憑證**：**僅擁有者（`owner`）可使用**，操作員不會看到此分頁且無法存取 `/api/tls*` API（嘗試存取會回傳 `403 FORBIDDEN` 並記錄於稽核 `tls.denied`）。透過 DuckDNS 動態 DNS 與 Let's Encrypt DNS-01 申請受信任憑證，簽發後不需重啟面板即熱切換生效。
- **帳號管理**：擁有者專屬功能，可建立、重設與刪除操作員帳號，並支援首次登入強制改密碼、自行變更密碼與工作階段立即失效。
- **面板日誌**：每個寫入動作記錄誰（使用者欄位）、何時、做了什麼，並支援依使用者篩選。檔案內容、密碼、雜湊、RCON 密碼與 DuckDNS token 不會寫進稽核。

編譯輸出在 `data\staging`。備份清單在 `data\backups\manifest.json`，檔案在 `data\backups\files\`。插件額外設定檔連結清單在 `data\plugin-files.json`。稽核在 `data\audit.jsonl`。

提交時只會加入允許編輯的那個檔，不會 `git add -A`，所以 sqlite 等執行期檔案不會被一起提交。若追蹤中的檔案有本機修改，快轉拉取會失敗，面板不會自動 stash。

## 插件管理（基本資訊、操作、原始碼與設定檔）

- **子資料夾插件與有源碼／無源碼狀態**：主列表以 `.smx` 插件為主（啟用中在前、已停用在後），遞迴掃描 `plugins\`（略過 `disabled` 與 `compiler_logs`）與 `plugins\disabled\` 最多 3 層且不跟隨符號連結；停用／啟用／發佈均會保留子資料夾相對路徑。依 `.smx` 檔名（不分大小寫）搜尋 `addons\sourcemod\scripting\`（排除 `include\` 與 `compiled\`），優先序為根目錄 `scripting\<base>.sp` → 子資料夾 `scripting\<base>\<base>.sp` → 最短路徑的同名檔。找到即顯示「有源碼」與相對路徑，否則顯示「無源碼」；其餘未對應任何 `.smx` 的 `.sp` 則列於「其他原始碼（未對應插件）」折疊區塊。
- **插件重載、停用與啟用**：
  - 每個已啟用插件的操作欄（以及詳情抽屜標題列）提供「重載」按鈕，確認後透過 RCON 送出 `sm plugins reload <相對路徑不含 .smx>` 並寫入稽核（`plugin.reload`）；若伺服器未啟動導致 RCON 無法連線，會回傳錯誤訊息並記錄失敗。
  - 「停用」會先嘗試送出 `sm plugins unload <相對路徑不含 .smx>`，再備份並移動至 `plugins\disabled\`（`plugin.disable`）；「啟用」會先備份並移回 `plugins\`，再嘗試送出 `sm plugins load <相對路徑不含 .smx>`（`plugin.enable`）。若 RCON 無法連線，檔案移動仍會完成並清楚提示不影響下次啟動。執行後的指令與 RCON 輸出會顯示於列表下方。
- **基本資訊與作者／版本欄位**：
  - 插件列表顯示「作者」與「版本」欄位（從 `.sp` 的 `Plugin myinfo` 解析，支援 `#define`、`const char` 與 `...` 字串串接；無法靜態解析的巨集例如 `SOURCEMOD_VERSION` 會以淡色顯示原始運算式），並透過 `mtime` + `size` 快取避免重複讀檔；篩選框可同時比對檔名、插件名稱、作者、版本與原始碼路徑。
  - 點選插件後預設開啟「基本資訊」分頁，顯示 `myinfo`（名稱、作者、版本、說明、網址，僅 `http://`／`https://` 顯示為可點擊連結）以及檔案資訊（`.smx` 路徑／狀態／大小／時間、原始碼路徑、設定檔路徑與存在狀態、偵測到的參數數量）。
- **原始碼編輯、編譯、發佈與推送流程**：
  1. 點選「有源碼」插件後，在「原始碼」分頁載入 `.sp`（含行號列與 Tab 縮排），按「儲存」會先建立時間戳備份並記錄稽核（`plugin.source.save`），亦可勾選「儲存後同時編譯」。
  2. 按「編譯」會呼叫 `spcomp.exe` 輸出到 `data\staging\`（不會直接蓋掉 `plugins\`），並高亮顯示錯誤與警告。
  3. 僅在本次工作階段編譯成功且原始碼未再修改時，「發佈到 plugins」按鈕才會啟用。確認對話框可勾選「發佈後重新載入插件（`sm plugins reload`）」；覆蓋前會先備份舊 `.smx` 並記錄稽核（`plugin.deploy`）。
  4. 按「推送到 GitHub」需填寫單行提交訊息並重新輸入面板密碼（不記錄密碼，錯誤計入登入鎖定）。面板只會 `git add`／`git commit` 該 `.sp` 單一檔案再 `git push origin HEAD`，不會帶入工作目錄內其他未追蹤或修改中的執行期檔案；若該檔沒有新變更：之前已提交但推送失敗的本機提交仍會補推，否則提示「沒有變更可提交」。操作結果會寫入稽核（`plugin.source.push`）。
  5. **推送驗證需求**：伺服器端（例如 DeskMiniX300）必須由「執行面板的同一個作業系統使用者帳號」事先完成 Git Credential Manager（或 SSH）登入 GitHub，否則推送會因 `GIT_TERMINAL_PROMPT=0` 而回報驗證失敗。
- **設定檔編輯與參數同步（`AutoExecConfig` 與依名稱比對）**：
  - 切換至「設定檔」分頁時，面板會先解析原始碼中第一個未註解的 `AutoExecConfig(autoCreate, name, folder)` 呼叫（支援字串常值與同檔內的 `#define` 字串巨集；若省略名稱或為空字串 `""`，依 SourceMod 規則預設為 `plugin.<插件名>`，資料夾預設為 `sourcemod`，對應 `cfg\<folder>\<name>.cfg`）。
  - **依插件名稱回退比對**：當插件沒有原始碼，或原始碼未使用 `AutoExecConfig`、路徑無法解析或不合法時，面板會自動在 `cfg\sourcemod\`（不遞迴、不分大小寫，略過符號連結與資料夾）依序比對 `<插件名>.cfg` 與 `plugin.<插件名>.cfg`（子資料夾插件僅取 `.smx` 檔名本身）。比對到時會標註「依名稱比對」並可正常表格式編輯與儲存；若無原始碼則隱藏「與原始碼同步」卡片並顯示說明，若有原始碼則仍可與該設定檔同步參數。若 `AutoExecConfig` 已解析出合法路徑但該檔尚未建立，則**不會**套用名稱比對，維持既有的缺少提示與「用源碼參數建立設定檔」流程。
  - 無源碼、未使用 `AutoExecConfig`、無法解析巨集且名稱比對亦無相符 `.cfg`，或 `AutoExecConfig` 找不到 `.cfg` 檔時會顯示清楚原因（若 `autoCreate` 為 `true`，插件通常會在首次載入時自動產生設定檔）；當 `.cfg` 尚未建立但源碼含有可建立的 `CreateConVar` 參數時，可直接點選「用源碼參數建立設定檔」。
  - 編輯器以表格列出各項設定名稱、值與上方說明註解，可就地修改參數值與上方 `//` 說明文字（方便翻成繁體中文），下方以唯讀顯示 AutoExecConfig 的 `Default`/`Minimum`/`Maximum` 與原始碼 `CreateConVar` 的「源碼說明」參考；儲存時僅改動被修改的參數值或說明區塊，並完整保留 BOM、換行格式（CRLF／LF）、`Default`/`Minimum`/`Maximum` 註解與其餘每一行，同時拒絕非法字元注入，並檢查檔案雜湊避免覆蓋外部修改。同步新增或移除其他參數時不會覆蓋既有參數已翻譯的說明。
  - **與原始碼同步**：面板會比對 `.sp` 及其雙引號本機 `#include`／`#tryinclude` 內的 `CreateConVar`／`AutoExecConfig_CreateConVar` 與現有 `.cfg` 項目，自動略過標記 `FCVAR_DONTRECORD` 的參數（例如版本號），並將差異分為「源碼有、設定檔沒有（新增）」與「設定檔有、源碼沒有（可能已廢棄）」兩組供逐項勾選（若上方表格有未儲存修改會先要求儲存）。確認同步前會先自動備份（`plugin-cfg-sync`），新增時以 SourceMod 格式附加於檔尾，移除時僅刪除該參數與緊鄰上方註解並保留檔頭與其餘設定，並寫入稽核（`plugin.cfg.sync`）。
  - 不是一般 `cvar 值` 格式的行（例如 KeyValues 區塊、大括號、值裡本身含引號的行）只會顯示、不能修改，也不會被列為已廢棄項目。
  - 非 UTF-8 編碼的 `.sp` 或 `.cfg`（例如以 GBK／Big5 存檔）只能檢視，面板會拒絕儲存以免亂碼，請先在電腦上轉成 UTF-8。
  - 儲存前會自動建立備份（`plugin-cfg`）並寫入稽核（`plugin.cfg.save`）。可勾選「同時透過 RCON 即時套用」（送出 `<cvar> "<值>"` 並寫入稽核 `plugin.cfg.apply`）；若未即時套用，設定會在換圖或伺服器重啟後生效。
  - **列表設定檔未同步徽章與篩選**：插件列表與詳情標題列會以與「設定檔」分頁相同的比對規則（`AutoExecConfig` 或依名稱回退比對、`.sp` 含雙引號本機 `#include` 的 `CreateConVar`、排除 `FCVAR_DONTRECORD`）即時標註狀態：缺少參數、多出可編輯廢棄參數、或缺少設定檔但源碼有可建立參數時顯示「設定檔未同步」徽章（滑鼠懸停顯示「缺 N 項、多 M 項」等詳細提示）；若原始碼含無法靜態解析的參數名稱且無明確缺少項，則顯示淡色「比對不確定」徽章而不誤判為未同步。比對結果依 `.sp`、include 與 `.cfg` 的修改時間及大小快取，避免重複讀檔；在設定檔分頁同步、建立或儲存後會自動重新整理列表。搜尋列旁提供「只顯示設定檔未同步」核取方塊，可與文字搜尋同時搭配篩選。
- **其他設定檔（附加額外檔案至插件）**：
  - 某些插件在 `addons\sourcemod\data\`、`configs\` 或 `cfg\` 下還有額外的設定、KeyValues 或 `.ini` 檔。開啟插件抽屜後可切換至「其他設定檔」分頁管理這些關聯檔案；連結清單儲存在 `data\plugin-files.json`（與檔案分頁套用相同路徑安全規則：僅限遊戲目錄內一般檔案，封鎖 `.git` 與符號連結跳脫）。已連結但不在這三個目錄內的檔案會繼續列出並標示「不在常用目錄」，可照常開啟或取消連結，但無法再從檔案樹新增這類路徑。
  - 面板會依插件名稱掃描 `data`、`configs`、`cfg` 目錄，並從 `.sp` 的 `BuildPath(Path_SM, ...)` 與路徑字串常值推估「可能的相關檔案」（排除主設定檔、已連結檔案與上述目錄以外的路徑，最多 20 筆），供使用者一鍵「加入」，不會自動連結；也可點選「從檔案樹加入」，在這三個目錄內瀏覽並預覽檔案內容後再確認連結。
  - 點選已連結檔案的「開啟」可在抽屜內直接檢視或編輯（若為一般 cvar 設定檔會以表格呈現，其餘文字檔以文字編輯器開啟，二進位／過大／非 UTF-8 檔則唯讀或僅顯示資訊）。若磁碟上的檔案已移除，仍會保留於清單中標示「找不到檔案」，方便手動「移除連結」；「移除連結」只會解除該插件與檔案的關聯，**絕不會刪除磁碟上的檔案**。
  - 擁有者與操作員皆可檢視、連結與取消連結（稽核 `plugin.files.link`、`plugin.files.unlink`）；**僅擁有者（`owner`）可儲存修改**（操作員送出儲存會回傳 `403 FORBIDDEN` 並記錄於稽核 `file.denied`），儲存前會先自動建立備份（`plugin-file-save`）、核對雜湊與修改時間、保留 BOM／換行格式，並寫入稽核（`plugin.files.save`）。
- **翻譯檔（SourceMod 語系短語編輯）**：
  - 切換至「翻譯檔」分頁時，面板會從 `.sp` 原始碼解析 `LoadTranslations(...)` 呼叫（支援常數與 `#define`；若無原始碼則依插件名稱於 `addons\sourcemod\translations\` 比對 `<插件名>.phrases.txt` 與 `plugin.<插件名>.txt`），並從 `addons\sourcemod\configs\languages.cfg` 載入可用語言清單。SourceMod 內建翻譯檔（如 `common.phrases.txt`、`basecommands` 等）會標示為「SourceMod 內建（唯讀）」且禁止修改。
  - 介面以英文（`en`）與 `#format` 為唯讀參考，可依語言切換、搜尋、只顯示尚未翻譯項目，或透過「新增語言」加入新語系（例如繁體中文 `zho`），並在佔位符（`{1}`、`%s`/`%d` 等）與英文不一致時提供非阻斷式提醒。
  - 儲存時採用局部文字拼接（text splicing）以原樣保留註解、縮排、BOM 與換行格式（CRLF／LF），僅寫入 UTF-8，並依檔案結構自動寫回主檔或 `translations\<lang>\<檔名>`；覆寫既有檔案前會先建立備份（`plugin-translation-save`）、檢查版本雜湊避免衝突，並記錄稽核（`plugin.translations.save`，不記錄翻譯全文）。**僅擁有者（`owner`）可儲存翻譯與執行「重新載入翻譯」**（透過 RCON 送出 `sm_reload_translations` 並記錄稽核 `plugin.translations.reload`），操作員為唯讀檢視（API：`/api/plugins/translations`、`/api/plugins/translations/file`、`/api/plugins/translations/save`、`/api/plugins/translations/reload`）。

## 工作坊地圖／VPK

- **steamcmd 路徑設定（僅擁有者）**：預設為 `C:\steamcmd\steamcmd.exe`（儲存在 `data\workshop.json`），**僅擁有者（`owner`）可查看與修改**（操作員介面會隱藏整個 steamcmd 設定區塊，API 亦不會回傳完整路徑）；儲存時會驗證絕對路徑、檔名（Windows 限 `steamcmd.exe`）與檔案存在性。下載與更新優先呼叫已設定的 `steamcmd`（`+login anonymous +workshop_download_item 550 <id> validate +quit`），失敗時若項目提供允許網域內的 Steam `file_url` 會自動改用備援下載，並驗證 VPK 標頭魔數（`0x55aa1234`）。若地圖分成多個 part，伺服器通常只要下載 part 1 就能正常運作，只有玩家端才需要下載全部 part。
- **伺服器執行中保護規則**：因 `srcds.exe` 會鎖定載入中的 VPK 檔案，伺服器執行期間**僅允許下載尚未安裝的新 VPK**（下載完成後需重新啟動伺服器才會載入，換圖不會載入新 VPK；伺服器執行中下載的項目會標示「待重啟載入」，看到伺服器停止後自動清除）；**更新既有 VPK、啟用、停用與刪除都必須先停止伺服器**（否則伺服器端回傳 `409 SERVER_RUNNING`）。若仍遇到 Windows 檔案鎖定（`EBUSY`／`EPERM`／`EACCES`），會回傳 `409 FILE_LOCKED`。
- **工作坊對應與更新檢查**：面板安裝或手動連結的項目記錄在 `data\workshop-maps.json`（以檔名為鍵，在 `addons\` 與 `addons\disabled\` 間移動時保留記錄）；純數字檔名（如 `634688101.vpk`）即為工作坊 ID，會直接連結到 `https://steamcommunity.com/sharedfiles/filedetails/?id=634688101`，面板下載的檔案也一律命名為 `<ID>.vpk`；這類未經面板安裝的檔案以檔案修改時間與工作坊更新時間比對。更新檢查透過 Steam Web API 批次查詢，僅接受 Left 4 Dead 2（AppID 550）單一項目（不支援合集）；手動連結時若本機修改時間不早於工作坊更新時間則視為最新，否則保留本機修改時間以提示更新。
- **權限與稽核**：擁有者與操作員皆可檢視清單、檢查更新、下載、更新（單項／全部更新）、啟用／停用與連結／取消連結工作坊地圖；**刪除 VPK 與查看／修改 steamcmd 路徑設定僅限擁有者（`owner`）**（操作員嘗試呼叫刪除或設定 API 會回傳 `403 FORBIDDEN` 並寫入稽核 `workshop.denied`）。所有成功與失敗操作均記錄至稽核（`workshop.*`）。

## 帳號管理

面板帳號分為兩種角色：

- **擁有者（`owner`）**：具備所有管理功能，且唯一可使用「帳號管理」、「HTTPS 憑證」、修改「啟動參數／開機自動啟動」、在「檔案」分頁修改／推送檔案，以及刪除工作坊 VPK 與檢視／修改 steamcmd 路徑設定。既有的舊版帳號（沒有 `role` 欄位或原本為 `admin`）在面板載入 `data\users.json` 時會自動升級為 `owner`。
- **操作員（`operator`）**：可使用面板各項日常伺服器管理功能（含使用已儲存參數啟動／停止伺服器、換圖、RCON、插件、日誌，以及工作坊地圖的下載、更新、啟用／停用與連結／取消連結），可唯讀檢視啟動參數（密碼類參數會遮蔽為 `***`）並在「檔案」分頁唯讀瀏覽整個 `left4dead2` 目錄，但無法修改啟動參數、開機自動啟動、修改／推送檔案、刪除工作坊 VPK 或檢視／修改 steamcmd 路徑設定，也不會看到「帳號管理」與「HTTPS 憑證」分頁（嘗試存取相關 API 會回傳 `403 FORBIDDEN` 並記錄於稽核 `account.denied`、`tls.denied`、`file.denied`、`launch.denied`、`workshop.denied`）。

主要流程與安全機制：

- **建立、重設密碼與刪除（僅限擁有者）**：
  - 在「帳號管理」中可建立操作員帳號、重設操作員密碼或刪除操作員帳號。建立新帳號時不可使用系統保留名稱（`system`、`unknown`，不分大小寫）。擁有者帳號受保護，無法從介面重設或刪除，也不允許刪除目前登入中的自己。
  - 建立、重設與刪除操作皆需重新輸入目前擁有者的面板密碼（錯誤會計入登入鎖定）並通過 CSRF 驗證。
  - 建立或重設時，系統會以加密亂數產生至少 20 字元、不含易混淆字元（`0/O/1/l/I`）的一次性密碼，僅在當次視窗顯示一次並提供複製按鈕，關閉視窗後即從畫面清除，也不會以明文儲存或寫入稽核。
- **首次登入強制變更密碼**：
  - 新建立的操作員帳號，或經擁有者重設密碼後的帳號，首次登入時會被強制要求設定新密碼；未完成變更前無法使用其他管理功能與 API（僅允許 `/api/me`、`/api/logout`、`/api/account/password`），畫面亦會顯示不可略過的改密碼視窗（提供登出選項）。
- **自行變更密碼**：
  - 所有已登入的使用者皆可從頁首按「變更密碼」修改自己的密碼。需驗證目前密碼（錯誤同樣計入登入鎖定），新密碼長度至少 10 字元、不可與帳號相同，也不可與目前密碼相同。
- **工作階段失效**：
  - 刪除操作員或重設其密碼時，會立即撤銷該帳號的所有既有工作階段；若帳號已被刪除，仍持有的舊 cookie 也會在下次請求時被拒絕並清除。
  - 自行變更密碼成功後，會立即登出該帳號在其他裝置／分頁的工作階段，僅保留目前這一個工作階段。
- **命令列重設與建立擁有者**：
  - 在伺服器本機執行 `npm run set-password -- <帳號>` 可建立新的擁有者帳號，或更新既有帳號的密碼（既有帳號會保留原本角色），並同時清除強制變更密碼的旗標。建立新帳號時同樣禁止使用系統保留名稱（`system`、`unknown`）；若該帳號已存在，重設密碼不受影響。
- **稽核事件與篩選**：
  - 帳號相關操作會寫入稽核事件：`account.create`、`account.delete`、`account.reset_password`、`account.password_change`、`account.forced_change_completed`、`account.denied`（不含任何密碼或雜湊）。
  - 「面板日誌」頁提供「使用者」欄位與使用者篩選下拉選單，可檢視特定操作者或系統自動動作（`system`，如自動啟動、自動清除日誌、自動檢查更新與憑證續期）的所有紀錄。

## HTTPS 憑證（DuckDNS + Let's Encrypt，僅限擁有者）

本功能僅限擁有者（`owner`）使用；操作員帳號不會顯示「HTTPS 憑證」導覽項目，且所有 `/api/tls*` API 都會拒絕操作員並寫入稽核 `tls.denied`。

若對外連線的 ISP 主機名稱無法自行控制 DNS 或 80/443 埠，可透過免費的 DuckDNS 子網域搭配 Let's Encrypt DNS-01 驗證，讓瀏覽器不再跳出憑證警告：

1. 前往 [DuckDNS](https://www.duckdns.org/) 註冊一個子網域（例如 `my-l4d2`，對應 `my-l4d2.duckdns.org`）並記下帳號的 token。
2. 登入面板後開啟左側「HTTPS 憑證」。
3. 填入 DuckDNS 子網域（不含 `.duckdns.org`）、token 與選填的聯絡 Email。
4. 按「儲存」（新增、更換或清除 token 時需再輸入面板密碼）。
5. 按「申請/更新憑證」（需再輸入面板密碼），面板會自動設定 DuckDNS TXT 記錄、等待公開 DNS 生效並完成 DNS-01 驗證，簽發後直接熱切換憑證，不需重啟面板。
6. 完成後改用 `https://<子網域>.duckdns.org:8443`（或你的面板連接埠）開啟即可。

重點說明：

- **自動更新與續期**：設定好子網域與 token 後，面板會每 5 分鐘更新一次 DuckDNS 公開 IP；憑證剩餘效期低於 30 天時會自動續期（啟動時與每 12 小時檢查一次）。
- **測試環境（Staging）**：初次測試可先勾選「使用 Let's Encrypt 測試環境（Staging）」，避免觸及正式環境的申請次數限制；確認流程沒問題再取消勾選並重新申請正式憑證。
- **金鑰與備援**：DuckDNS token 只儲存在 `data\tls.json`（權限 0600，寫入後介面與 API 不再回傳，也不會寫入日誌或稽核）；ACME 帳號金鑰與憑證存在 `data\tls\`。既有的自簽憑證（`data\certs\`）完全保留作為備援，未申請或憑證異常時仍可正常啟動。
- **自我更新依賴安裝**：本功能新增 `acme-client` 套件，因 `package-lock.json` 相依清單有變動，面板自我更新時會自動執行 `npm ci --omit=dev` 安裝，不需手動處理。

## FastDL 公開下載（`/fastdl/`）

面板提供免登入的公開唯讀路徑 `/fastdl/`，讓 Left 4 Dead 2 遊戲客戶端可直接從面板同一個 HTTPS 網址高速下載伺服器自訂資源（不需另外架設 Nginx 或 IIS）。

- **檔案放置位置**：放在面板資料夾下的 `data\fastdl`（面板啟動時會自動建立此資料夾；因面板自我更新會跳過 `data\`，放在這裡不會被更新覆蓋）。請依照 `left4dead2` 的目錄結構放置，例如：
  - `data\fastdl\sound\music\lastman\lms_music.mp3`
  - 若提供 bzip2 壓縮檔，放在同位置並加上 `.bz2`（例如 `data\fastdl\sound\music\lastman\lms_music.mp3.bz2`），遊戲客戶端會優先嘗試下載 `.bz2`，不存在時再改抓原檔。
- **`server.cfg` 設定範例**：
  ```cfg
  sv_allowdownload 1
  sv_downloadurl "https://your-host.duckdns.org:8443/fastdl"
  ```
  請將主機名稱與連接埠換成玩家實際連得上的面板 HTTPS 網址（建議搭配正式 TLS 憑證，例如 DuckDNS + Let's Encrypt）。
- **傳輸與快取**：支援 `GET`、`HEAD` 與單一位元組 `Range` 續傳（回應 `206` 與 `Content-Range`；不合法或超出範圍回 `416`），並附帶 `Accept-Ranges: bytes`、`Last-Modified` 與 `Cache-Control: public, max-age=3600`。
- **安全限制**：
  - **純唯讀、不列目錄**：僅允許 `GET` 與 `HEAD`，其他方法回傳純文字 `405`（附 `Allow: GET, HEAD`）；存取 `/fastdl`、`/fastdl/` 或任何子資料夾一律回傳 `404`，不列出檔案清單。
  - **副檔名白名單（不分大小寫）**：僅允許 `.bz2`，以及去掉結尾 `.bz2` 後為 `.mp3`、`.wav`、`.ogg`、`.vpk`、`.bsp`、`.nav`、`.ain`、`.txt`、`.nut`、`.mdl`、`.vtx`、`.vvd`、`.phy`、`.vtf`、`.vmt`、`.pcf` 的檔案；其他副檔名一律回傳 `404`。
  - **路徑與符號連結隔離**：嚴格檢查路徑穿越（`..`、編碼／雙重編碼、反斜線、空片段、隱藏檔、控制字元與 Windows 保留名稱）並以 `realpath` 驗證目標檔案位於 `data\fastdl` 內，無法讀取 `data\` 底下的 `users.json`、`audit.jsonl` 等其他檔案。
  - **找不到一律回傳 `404`**：`/fastdl/` 底下任何不存在或被拒絕的請求皆回傳純文字 `404`（`Cache-Control: no-store`），絕不會落到面板的 `index.html`。

## 安全性

- 首頁 `/` 僅公開快取的伺服器與玩家基本資訊（不含 Steam ID、IP、原始輸出與版本資訊），並對 `/api/public/status` 套用每 IP 速率限制；所有管理功能與 API 皆需要登入。工作階段 cookie 是 `HttpOnly`、`Secure`、`SameSite=Strict`。
- 變更類請求需要 CSRF 權杖，並核對 `Origin`。
- 同一帳號 15 分鐘內失敗 5 次，或同一 IP 失敗 30 次，會鎖定 15 分鐘。鎖定狀態寫在 `data\lockout.json`，重開面板不會清掉。
- 密碼用 Node.js 內建的 scrypt 儲存（`data\users.json`）。
- 有 HSTS、`X-Frame-Options: DENY`、`nosniff`、嚴格的 Content-Security-Policy 等標頭。
- `git` 與 `spcomp.exe` 用 `execFile` 的參數陣列。Windows 上 `srcds.exe` 由 `cmd.exe /c start` 開新主控台（`shell: false`，參數已檢查過才組進那一行）。兩者都不把使用者輸入交進 shell。網頁不能改 `srcds.exe` 的路徑。
- 面板更新也只用 `execFile` / `spawn` 的參數陣列（`shell: false`）。更新包會先核對 SHA-256，解壓時拒絕 `..`、絕對路徑與符號連結。不會自動安裝，必須再輸入管理員密碼。更新不會對 srcds 下 `quit` 或 `taskkill`。
- 對外開放時請用長密碼。自簽憑證能加密，但不能向陌生人證明身分；能的話換正式憑證。

## 版本

登入頁與登入後頁首會顯示正在跑的版本，來源是 `package.json` 的 `version`。`/api/health` 也會回傳同一個版本。

## 發布新版本

推送符合 `v1.2.3` 這種格式的 tag（或在 GitHub Actions 手動執行 Release，並填同一個已存在的 tag）時，工作流程會先跑測試，再用 `git archive` 打包 `l4d2-panel.zip`（不含 `node_modules`、`data`、`config.json`、憑證），另附 `SHA256SUMS`，並建立 GitHub Release。

### 更新日誌（`CHANGELOG.md`）與發布說明流程

專案根目錄的 `CHANGELOG.md` 以繁體中文記錄各版本重點，格式為：

```markdown
## 1.1.0 - 2026-12-10

### 新增
- 重點項目一

### 變更
- 重點項目二

### 修正
- 重點項目三
```

- 打 tag 之前，請先在 `CHANGELOG.md` 補上該版本的 `## <版本號> - <日期>` 區段（或把原本的 `未發布` 改成實際日期），並同步更新 `package.json` 的 `version` 後提交。
- `.github/workflows/release.yml` 在建立 GitHub Release 時，會執行 `node scripts/changelog-section.js "$RELEASE_TAG"` 擷取該版本區段輸出至 `release-notes.md` 並以 `--notes-file release-notes.md` 發布；若 `CHANGELOG.md` 找不到對應版本或內容為空，會自動回退使用 `--generate-notes`。

`package.json` 的 `version` 必須與 tag 去掉開頭 `v` 之後相同。例如要發 1.1.0：

```bat
REM 先更新 CHANGELOG.md 並把 package.json 的 version 改成 1.1.0 後提交
git tag v1.1.0
git push origin main
git push origin v1.1.0
```

發布完成後，Release 頁會有 `l4d2-panel.zip` 與 `SHA256SUMS`。面板只會「檢查」這個發布，不會自己安裝。

## 面板自我更新

既有的 `config.json` 不必改。沒有寫 `update` 時，預設是：

| 鍵 | 預設 |
| --- | --- |
| `update.enabled` | `true`（只自動檢查，不會自動安裝） |
| `update.repo` | `Laughalone/l4d2-panel` |
| `update.intervalHours` | `6` |
| `update.keepBackups` | `3` |
| `update.assetName` | `l4d2-panel.zip` |
| `update.checksumName` | `SHA256SUMS` |
| `update.healthTimeoutSec` | `60` |
| `update.token` | 空（不使用 GitHub token） |

版本檢查不走 GitHub REST API（那個未登入額度是每小時 60 次，而且是整台電腦的對外 IP 共用）。它只對 `https://github.com/<owner>/<repo>/releases/latest` 發一次 GET、不跟著重新導向，從 `Location` 讀出最新的 tag，再從 `https://github.com/<owner>/<repo>/releases/download/<tag>/` 下載 zip 與 `SHA256SUMS`。失敗不會自動重試。頁面每 30 秒只問面板自己的 `/api/update`，不會連 GitHub。開機後約 15 秒會查一次，之後每 `intervalHours` 小時一次；按「檢查更新」也只查一次。

更新重點優先從 `https://raw.githubusercontent.com/<owner>/<repo>/<tag>/CHANGELOG.md` 讀取（不計入 GitHub API 每小時 60 次額度，限制 200 KB、逾時 15 秒），自動擷取新於目前安裝版本的所有區段（由新到舊）並快取於 `data\update\notes-cache.json`（6 小時 TTL，當最新 tag 或已安裝版本變更時自動失效）。只有在 raw `CHANGELOG.md` 讀取失敗或找不到相符區段時，才會回退呼叫 `api.github.com` 讀取 GitHub Release 說明（沿用 ETag、`304` 快取與 403／429 速率限制提示，且不影響版本檢查與更新）。`update.token` 留空即可；若要提高備援 API 額度，可在 `config.json` 填 GitHub token，或設環境變數 `PANEL_UPDATE_TOKEN`（只送往 `api.github.com`，不會送往 `raw.githubusercontent.com`、不會寫進稽核，也不會送到瀏覽器或下載網址）。

頁首的「檢查更新」會立刻再查一次。有新版本時，總覽上方會直接展開「更新重點」（以安全純 DOM 解析渲染，不解譯 HTML），下方提供「立即更新」與次要的「在 GitHub 查看」連結。

「立即更新」需要已登入的管理員、CSRF，以及再輸入一次面板密碼（錯誤會算進登入鎖定，與強制結束相同）。它會：

1. 下載 Release 的 zip 與 `SHA256SUMS`，SHA-256 不符就停止，面板保持原樣。
2. 解壓到 `data\update\staging`。路徑含 `..`、磁碟機代號、絕對路徑或符號連結會被拒絕。
3. 由一個獨立的更新程式等待目前這個面板行程結束。srcds 是另一個主控台，不會被關掉。
4. 把目前安裝備份到 `data\update\backups`（不含 `node_modules`、`data`、`config.json`、`.env`、憑證），只保留最近幾份。
5. 蓋上新檔，但不會改 `config.json`、`.env`、`data\`（含憑證與帳號）或 `node_modules`。
6. 只有依賴真的變了才執行 `npm ci --omit=dev`（透過 Node 旁邊的 `npm-cli.js`，不用 shell）。只改 `package.json` / lock 檔自己的版本號不會重裝。
7. 用跟現在一樣的隱藏或顯示方式重新啟動面板。工作排程器若是直接跑 `node src\index.js`，有主控台就視為顯示；`start-panel-hidden.vbs` 會設 `PANEL_WINDOW=hidden`。重新註冊工作會改跑 `scripts\run-visible.js`，明確標成顯示視窗。
8. 向 `https://127.0.0.1:<port>/api/health` 確認版本。沒有在時限內起來，就只結束新的面板行程（不用 `taskkill /T`），回復備份與原本的 `node_modules`，再把舊版拉起來。

稽核會留下 `update.check`、`update.apply`、`update.rollback`。密碼不會寫進稽核。

## 把已經在跑的 v4 換成 1.0.0

目前 `D:\l4d2-panel` 還沒有更新程式。第一次要手動蓋上 1.0.0，之後才能在網頁裡更新。下面這些步驟不會關閉 srcds。

在 PowerShell 執行。先確認要結束的是面板，不是遊戲：

```powershell
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Select-Object ProcessId, CommandLine
```

只結束命令列含 `src\index.js` 的那個 PID。不要用 `taskkill /IM node.exe`，也不要關 srcds 的視窗。

```powershell
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.CommandLine -match 'src\\index\.js' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
```

下載並核對 Release（把網址裡的版本換成你要裝的 tag）：

```powershell
$zip = "$env:TEMP\l4d2-panel.zip"
$sums = "$env:TEMP\SHA256SUMS"
Invoke-WebRequest https://github.com/Laughalone/l4d2-panel/releases/download/v1.0.0/l4d2-panel.zip -OutFile $zip
Invoke-WebRequest https://github.com/Laughalone/l4d2-panel/releases/download/v1.0.0/SHA256SUMS -OutFile $sums
$hash = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
$line = Get-Content $sums | Where-Object { $_ -match 'l4d2-panel\.zip' } | Select-Object -First 1
$expected = ($line -split '\s+')[0].ToLower()
if ($hash -ne $expected) { throw "SHA-256 不符：$hash" }
$stage = "$env:TEMP\l4d2-panel-100"
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
Expand-Archive $zip -DestinationPath $stage -Force
robocopy $stage D:\l4d2-panel /E /XD node_modules data certs .git /XF config.json .env
```

`robocopy` 的結束代碼 0 到 7 都表示複製成功，PowerShell 可能仍把它當成錯誤。`config.json`、`.env` 與整個 `data\`（帳號、憑證、稽核、啟動參數）會留在原地。1.0.0 沒有新增 npm 依賴；若 `node_modules` 已在，可略過重裝。不確定的話：

```powershell
Set-Location D:\l4d2-panel
npm ci --omit=dev
```

再啟動面板（不會因為這次重開而去關掉或重開已經在跑的 srcds；同一個開機時段的自動啟動只會做一次）：

```powershell
Start-ScheduledTask -TaskName 'L4D2Panel'
```

若要讓之後的自我更新明確沿用「顯示主控台」：

```powershell
powershell -ExecutionPolicy Bypass -File D:\l4d2-panel\scripts\register-logon-task.ps1
Start-ScheduledTask -TaskName 'L4D2Panel'
```

確認版本：

```bat
curl.exe -k https://127.0.0.1:8443/api/health
```

應看到 `"version":"1.0.0"`。登入頁也會顯示這個版本。

## 從 1.0.0 手動換成 1.0.2

1.0.0 的更新程式會等面板自己結束。1.0.0 那個結束動作不可靠（工作排程的連線還在時，行程不會退出），所以 1.0.0 裝不上後面的版本。請手動蓋上 1.0.2，不要按 1.0.0 的「立即更新」。

依賴沒有變，**不必** `npm ci`。`node_modules` 留著即可。

```powershell
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.CommandLine -match 'src\\index\.js' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
$zip = "$env:TEMP\l4d2-panel-102.zip"
$sums = "$env:TEMP\SHA256SUMS-102"
Invoke-WebRequest https://github.com/Laughalone/l4d2-panel/releases/download/v1.0.2/l4d2-panel.zip -OutFile $zip
Invoke-WebRequest https://github.com/Laughalone/l4d2-panel/releases/download/v1.0.2/SHA256SUMS -OutFile $sums
$hash = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
$line = Get-Content $sums | Where-Object { $_ -match 'l4d2-panel\.zip' } | Select-Object -First 1
if ($hash -ne ($line -split '\s+')[0].ToLower()) { throw "SHA-256 mismatch" }
$stage = "$env:TEMP\l4d2-panel-102"
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
Expand-Archive $zip -DestinationPath $stage -Force
robocopy $stage D:\l4d2-panel /E /XD node_modules data certs .git /XF config.json .env
powershell -ExecutionPolicy Bypass -File D:\l4d2-panel\scripts\register-logon-task.ps1
Start-ScheduledTask -TaskName 'L4D2Panel'
curl.exe -k https://127.0.0.1:8443/api/health
```

`robocopy` 的 0 到 7 都算成功。應看到 `"version":"1.0.2"`。註冊腳本若還是改不了現有工作，它會說明原因並正常結束；舊的動作 `node src\index.js` 一樣會跑這個資料夾裡的新檔，可以照樣 `Start-ScheduledTask`。srcds 不要關。

## 測試

在這個目錄：

```bat
npm test
```

測試使用 Node.js 內建測試器，Linux 與 Windows 都可以跑。包含路徑穿越、RCON 封包（含模擬 RCON 伺服器）、Git / spcomp 的參數組裝（不真的執行遊戲編譯器）、密碼雜湊與登入鎖定，以及更新用的版本比較、SHA-256、zip 路徑穿越與失敗回復。

## 故障排除

- **登入頁說尚未設定密碼**：再跑一次 `npm run set-password`。
- **總覽顯示離線**：遊戲沒開、RCON 位址錯，或密碼不對。開機自動啟動若是關的，面板不會自己把 srcds 叫起來。`-usercon` 與 `rcon_password` 必須在伺服器設定裡生效。
- **更新後又回到舊版本**：看 `data\update\updater.log` 與稽核的 `update.rollback`。常見原因是新行程沒有在時限內通過 `/api/health`，或 SHA-256 不符。srcds 不該因此停止。
- **檢查更新說速率限制**：版本檢查本身不計入 API 的每小時 60 次。若畫面寫了台北時間，那是發行說明的 API 額度用完，或是 GitHub 網頁也暫時拒絕。到那個時間再按一次即可，不要連續重試。1.0.0 的檢查仍會打 API，請見下方「從 1.0.0 到 1.0.1」。
- **寫入失敗，提到唯讀或雲端硬碟**：Google 雲端硬碟或檔案內容可能把檔案設成唯讀。取消唯讀後再試。面板不會自行改屬性。
- **部署插件時檔案被鎖定**：srcds 可能正載入該 `.smx`。先在主控台 `sm plugins unload 檔名.smx`，再部署。停用時面板會先嘗試卸載。
- **Git 拉取失敗**：看畫面上的 git 訊息。快轉失敗通常是本機改過已追蹤的檔案。
- **推送失敗**：這台電腦沒有 GitHub 認證，或遠端不是 fast-forward。面板不會強制推送。
- **提交失敗，訊息提到 user.email**：先設定 `git config user.name` 與 `user.email`。
- **瀏覽器一直轉圈或憑證錯誤**：確認網址是 `https://` 和連接埠 `8443`。自簽憑證需要手動信任。
- **隱藏啟動後沒有畫面**：看 `data\panel-stdout.log`。
- **命令提示字元中文亂碼**：先執行 `chcp 65001`。

## 設定檔對應的環境變數

| 變數 | 作用 |
| --- | --- |
| `PANEL_CONFIG` | 設定檔路徑 |
| `PANEL_HOST` / `PANEL_PORT` | 監聽位址與連接埠 |
| `PANEL_RCON_HOST` / `PANEL_RCON_PORT` / `PANEL_RCON_PASSWORD` | RCON |
| `PANEL_GAME_DIR` / `PANEL_SERVER_ROOT` | 遊戲與伺服器目錄 |
| `PANEL_TLS_CERT` / `PANEL_TLS_KEY` | 憑證與私鑰 |
| `PANEL_TLS_AUTO=0` | 不要自動產生自簽憑證 |
| `PANEL_UPDATE_TOKEN` | 選用的 GitHub token，只用來讀發行說明 |
