# L4D2 指揮面板

Left 4 Dead 2 專用伺服器（SourceMod）的自架網頁管理面板。它跑在伺服器同一台 Windows 11 上，用瀏覽器管理插件、設定檔、日誌與 RCON。

總覽可以啟動 `srcds.exe`，也可以用 RCON `quit` 停止它。在 Windows 上啟動會透過 `cmd /c start` 開一個新的主控台視窗（與捷徑相同），不用 `DETACHED_PROCESS`，關掉面板後遊戲仍繼續跑。啟動後會再確認約 8 秒；若行程立刻結束，畫面會顯示失敗。啟動參數存在 `data\launch.json`。

登入後若總覽的「開機登入後自動啟動」是開的（預設開），面板會用已存參數自動啟動 srcds。每個 Windows 開機時段只做一次：先等預設 20 秒讓網路起來，並記住這次開機時間。同一個開機期間只是重開面板（例如蓋過程式檔）不會再啟動。若 srcds 已在跑，會略過並寫進稽核（使用者為 `system`）。開關與延遲存在 `data\autostart.json`。

「停止伺服器」是 RCON `quit`。若行程當掉、沒有反應，可用「強制結束伺服器」：必須再輸入面板密碼（錯誤會算進登入鎖定）。它只會 `taskkill /PID /T /F` 路徑與設定檔裡 `srcds.exe` 相同的行程，並盡量只結束佔用啟動連接埠的那一個，不會用檔名一次砍掉所有 srcds。`srcds.exe` 的路徑來自設定檔，網頁不能改。主控台仍然拒絕直接輸入 `quit`。面板不會控制 seDirector。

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
| RCON | `192.168.8.169:27015` |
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
   - `server.rcon.host` / `server.rcon.port`：遊戲聽的位址，預設 `192.168.8.169:27015`。  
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

   再執行一次可以改密碼。換成別的帳號名稱會新增第二個管理員，權限相同。帳號只允許英數、`.`、`_`、`-`。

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

從區網其他裝置連時，用這台電腦的 IP，例如 `https://192.168.8.169:8443`。自簽憑證要在瀏覽器按繼續。

關掉這個命令視窗就會停掉面板。遊戲伺服器不受影響。

## 開機自動執行（不需要系統管理員）

遊戲是在你的互動工作階段跑，面板也建議登入後啟動。

### 工作排程器（建議）

```powershell
powershell -ExecutionPolicy Bypass -File D:\l4d2-panel\scripts\register-logon-task.ps1
```

這會為目前使用者註冊「登入時」工作 `L4D2Panel`，不要求最高權限。取消：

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

服務帳號必須讀得到遊戲目錄，也要有你的 Git 認證（若要推送）。家用這台機器以「登入時啟動」比較符合 seDirector 的互動工作階段。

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

- **總覽**：RCON `status`（主機名稱、地圖、玩家）、更換地圖、啟動／停止專用伺服器、`sm plugins list` / `reload` / `refresh`，以及指令歷史的 RCON 主控台。主控台拒絕 `quit`、`exit`、`_restart`、`crash`、`shutdown`；停止請用「停止伺服器」（確認後送出 RCON `quit`）。
- **啟動參數**：預設顯示為 `srcds.exe -console -game "left4dead2" -maxplayers 31 +map "c2m1_highway" -port 27015 +exec server.cfg +exec ban.cfg +log on +sv_lan 0 -tickrate 64 -stringtables`。引號只包沒有空白的遊戲名與地圖名，實際傳給 srcds 的參數與先前手動啟動相同。人數、地圖、連接埠、tick、要 exec 的 cfg 與額外參數可改，按儲存或啟動後寫入 `data\launch.json`。若 `srcds.exe` 已在執行，或該連接埠已有人在聽，啟動會被拒絕。工作目錄是 `server.root`。
- **開機自動啟動**：預設開啟。用系統開機時間（不需要系統管理員）判斷是不是同一次開機。總覽可關閉，或把延遲改成 0 到 180 秒。上次結果會顯示在啟動卡片上。
- **插件**：列出 `.sp` 與 `.smx`（含 `plugins\disabled`）、修改時間，以及 `.smx` 是否比 `.sp` 舊。Git 狀態與 `git pull --ff-only`。用 `spcomp.exe` 編譯到面板自己的 `data\staging`（不在 `plugins` 裡），再部署進 `plugins`。被覆蓋的檔案會先做時間戳備份，可一鍵還原。部署後可選擇用 RCON 重新載入。啟用/停用是在 `plugins` 與 `plugins\disabled` 之間移動，移動前會備份。
- **檔案**：只允許 `cfg\`、`addons\sourcemod\configs\`，以及（可關）`scripting\` 的文字檔。儲存前顯示差異、先備份，並可選擇 `git commit` 這一個檔案。**推送是獨立按鈕**，不會在儲存時一起執行。路徑不能跑出允許的根目錄，符號連結一律拒絕。
- **日誌**：SourceMod 日誌、`logs\`（若存在）與 `console.log`（若存在）的尾端，可自動更新。
- **稽核**：每個寫入動作記錄誰、何時、做了什麼。檔案內容與 RCON 密碼不會寫進稽核。

編譯輸出在 `data\staging`。備份清單在 `data\backups\manifest.json`，檔案在 `data\backups\files\`。稽核在 `data\audit.jsonl`。

提交時只會加入允許編輯的那個檔，不會 `git add -A`，所以 sqlite 等執行期檔案不會被一起提交。若追蹤中的檔案有本機修改，快轉拉取會失敗，面板不會自動 stash。

## 安全性

- 全部頁面都要登入。工作階段 cookie 是 `HttpOnly`、`Secure`、`SameSite=Strict`。
- 變更類請求需要 CSRF 權杖，並核對 `Origin`。
- 同一帳號 15 分鐘內失敗 5 次，或同一 IP 失敗 30 次，會鎖定 15 分鐘。鎖定狀態寫在 `data\lockout.json`，重開面板不會清掉。
- 密碼用 Node.js 內建的 scrypt 儲存（`data\users.json`）。
- 有 HSTS、`X-Frame-Options: DENY`、`nosniff`、嚴格的 Content-Security-Policy 等標頭。
- `git` 與 `spcomp.exe` 用 `execFile` 的參數陣列。Windows 上 `srcds.exe` 由 `cmd.exe /c start` 開新主控台（`shell: false`，參數已檢查過才組進那一行）。兩者都不把使用者輸入交進 shell。網頁不能改 `srcds.exe` 的路徑。
- 對外開放時請用長密碼。自簽憑證能加密，但不能向陌生人證明身分；能的話換正式憑證。

## 測試

在這個目錄：

```bat
npm test
```

測試使用 Node.js 內建測試器，Linux 與 Windows 都可以跑。包含路徑穿越、RCON 封包（含模擬 RCON 伺服器）、Git / spcomp 的參數組裝（不真的執行遊戲編譯器）、密碼雜湊與登入鎖定。

## 故障排除

- **登入頁說尚未設定密碼**：再跑一次 `npm run set-password`。
- **總覽顯示離線**：遊戲沒開、RCON 位址錯，或密碼不對。面板不會幫你啟動 srcds。`-usercon` 與 `rcon_password` 必須在伺服器設定裡生效。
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
