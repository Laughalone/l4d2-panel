# L4D2 伺服器面板（L4D2 Admin Panel）

[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](LICENSE)

專為 **Left 4 Dead 2 專用伺服器（SourceMod）** 打造的繁體中文自架網頁管理面板。直接執行於伺服器所在的 **Windows 10 / 11** 主機上，純 Node.js、免資料庫、免 Docker，開瀏覽器就能完成開關服、換圖、RCON、插件安裝與更新、設定檔／翻譯檔編輯、Steam 工作坊地圖管理、SourceMod／Metamod 升級與自動備份還原。

> 完整進階設定（開機自啟、DuckDNS HTTPS、帳號權限細節、API 與測試說明）請見 [進階使用手冊（docs/GUIDE.md）](docs/GUIDE.md)，各版本變更紀錄請見 [更新日誌（CHANGELOG.md）](CHANGELOG.md)。

---

## 畫面預覽

### 總覽與即時玩家管理
![總覽與即時玩家管理](docs/screenshots/dashboard.png)

### 插件管理、原始碼編譯與更新檢查
![插件管理與更新檢查](docs/screenshots/plugins.png)

### Steam 工作坊地圖與合集批次下載
![Steam 工作坊地圖與合集管理](docs/screenshots/workshop.png)

### 系統與備份（SourceMod／Metamod／Extensions 平台管理）
![系統與備份及平台管理](docs/screenshots/maintenance.png)

---

## 核心特色

- **總覽與公開狀態頁**：未登入訪客可檢視伺服器名稱、線上人數、即時玩家清單與**當前地圖封面卡片**（自動對應官方戰役中文名稱與 Steam 工作坊封面連結）；登入後可直接啟動／停止／重啟／強制結束 `srcds.exe`、安全換圖（自動偵測 `sm_changelevel`）、開機自動啟動與崩潰守護重啟。
- **插件管理、安裝與更新精靈**（安裝／更新限擁有者）：
  - **免 GitHub API 額度「更新來源庫」**：可登錄知名作者的 GitHub 合集 Repo 或**作者個人主頁**，一鍵檢查更新自動索引 `.sp` 並比對版本，提供精確子資料夾一鍵更新。
  - **AlliedModders 半自動引導 + 多檔拖放**：遇到 Cloudflare 防護自動切換引導流程，支援持續拖放追加 `.sp`、`gamedata`、翻譯檔、`.cfg`、`.inc` 或 `.zip`，合併至同一次試編譯與部署；檢查更新亦自動回退至 `sourcemod.net/newstats.php` 比對版本。
  - **安全本機編譯與差異比對**：絕不直接套用來源預編譯 `.smx`，一律在暫存區以本機 `spcomp.exe` 試編譯、兩層依賴檢查（`.inc` 與執行期 `SharedPlugin`）、`.inc` 異動影響範圍批次重編，並內建 **Myers／Patience／LCS** 三種可切換檔案差異比對演算法（自動正規化 CRLF／LF）。
  - **插件清單進階操作**：支援篩選、依「插件名稱／作者／原始碼時間／上次檢查時間」表頭排序，並可在右側編輯 `.sp` 原始碼、同步 `AutoExecConfig` 設定檔、編修多語系翻譯檔與一鍵重載。
- **Steam 工作坊地圖（VPK）與合集管理**：輸入單一工作坊網址／ID 或**工作坊合集（Collection）**即可批次解析並透過 `steamcmd`（含備援下載）安裝自訂地圖，支援批次檢查更新、單項或全部更新、啟用／停用與自動關聯換圖清單。
- **系統維護、核心升級與跨機備份還原**（限擁有者）：
  - **SourceMod／Metamod／Extensions 管理**：支援穩定版（Stable）與開發版（Dev）分支切換與安全升級（升級前自動備份並保留既有設定檔）；以 `sm exts list` 列出已載入擴充，自動辨識 SourceMod 內建擴充，第三方擴充支援綁定 GitHub、LimeTech（`builds.limetech.io`）或 AlliedModders 追蹤新版。
  - **可攜式快照備份與 `server.cfg` 視覺化編輯**：一鍵打包／跨機還原伺服器設定與插件（自動排除敏感密碼與 VPK），內建無損 `server.cfg` 視覺化表單與 SteamCMD 伺服器本體安裝／更新。
- **檔案編輯與面板日誌**：全遊戲目錄安全瀏覽、編輯前自動備份與一鍵還原、多人軟鎖定提示與樂觀鎖防覆蓋、RCON 快捷命令選單、日誌檢視與自動清理，以及完整面板日誌稽核。
- **權限分級與安全防護**：區分**擁有者（Owner）**與**操作員（Operator）**權限；內建登入失敗鎖定、CSRF 防護、嚴格 CSP、自簽或 **DuckDNS + Let's Encrypt 自動續簽 HTTPS**，並支援面板線上自我更新與一鍵回滾舊版。

---

## 系統需求

- **作業系統**：Windows 10 / 11（因需管理 `srcds.exe`、`spcomp.exe` 與工作排程器，目前僅支援 Windows）
- **Node.js**：`v22` 以上（建議 `v24` LTS），純 JavaScript 依賴，不需 Python、Docker 或 Visual Studio 編譯工具
- **L4D2 伺服器**：已安裝 Metamod:Source 與 SourceMod（建議保留 `addons/sourcemod/scripting/spcomp.exe`）

---

## 快速上手（5 步驟）

### 1. 下載最新版本
前往本專案的 [GitHub Releases](https://github.com/Laughalone/l4d2-panel/releases/latest) 下載 `l4d2-panel.zip`，解壓縮至自訂資料夾（例如 `C:\l4d2-panel`）。

### 2. 安裝相依套件
在該資料夾開啟命令提示字元（CMD）或 PowerShell 執行：

```powershell
npm ci --omit=dev
```

### 3. 建立並編輯設定檔
複製範例設定檔後，用記事本開啟 `config.json`：

```powershell
Copy-Item config.example.json config.json
notepad config.json
```

確認以下必要欄位（Windows 路徑請使用雙反斜線 `\\` 或正斜線 `/`）：
- `server.root`：L4D2 專用伺服器根目錄（內含 `srcds.exe`）
- `server.gameDir`：`left4dead2` 資料夾路徑
- `server.rcon.host` / `port`：預設為 `127.0.0.1` / `27015`；若 `autoReadFromServerCfg` 維持 `true`，會自動從 `cfg/server.cfg` 讀取 `rcon_password`

### 4. 啟動面板
直接雙擊 `start-panel.cmd`（或執行 `npm start`）。首次啟動會自動產生自簽 HTTPS 憑證與一組隨機管理員密碼，請留意終端機印出的帳號與臨時密碼。

### 5. 登入並變更密碼
以瀏覽器開啟 `https://127.0.0.1:8443`（首次開啟自簽憑證請點「進階 → 繼續前往」），使用終端機顯示的臨時密碼登入後，系統會引導你設定新密碼，即可開始管理伺服器。

> 若需要設定「開機背景自動啟動」或「DuckDNS 免費正式 HTTPS 憑證」，請參考 [docs/GUIDE.md](docs/GUIDE.md)。

---

## 內建 FastDL（`/fastdl/`）

面板內建免登入的公開唯讀 `/fastdl/` 路徑，讓 Left 4 Dead 2 遊戲客戶端直接透過面板同一個 HTTPS 網址下載自訂音效、材質、模型與地圖等資源（亦支援 `.bz2` 壓縮檔）：

- **檔案放置位置**：放在面板資料夾下的 `data\fastdl`（啟動面板時會自動建立，自我更新不會覆蓋 `data` 目錄），依 `left4dead2` 相對目錄結構擺放，例如 `data\fastdl\sound\music\lastman\lms_music.mp3`（或壓縮版 `lms_music.mp3.bz2`）。
- **`server.cfg` 設定範例**（依實際對外網址與面板連接埠調整）：
  ```cfg
  sv_allowdownload 1
  sv_downloadurl "https://your-host.duckdns.org:8443/fastdl"
  ```
- **安全限制**：僅開放唯讀下載（只允許 `GET`／`HEAD`，其他方法回傳 `405`）、禁止列出目錄、防範路徑穿越與符號連結逃逸，只允許遊戲資源副檔名（`.bz2` 及去掉 `.bz2` 後的 `.mp3`、`.wav`、`.ogg`、`.vpk`、`.bsp`、`.nav`、`.ain`、`.txt`、`.nut`、`.mdl`、`.vtx`、`.vvd`、`.phy`、`.vtf`、`.vmt`、`.pcf`）；找不到檔案或不允許的路徑一律回傳純文字 `404`，絕不回傳面板頁面或暴露 `data` 目錄其他檔案。

---

## 對外開放安全建議

- **不要對外網開放 RCON 連接埠（27015 TCP）**：讓面板與 `srcds.exe` 跑在同一台主機，RCON 維持 `127.0.0.1` 即可。
- **使用強密碼並區分帳號角色**：若有共同管理員，建議於「帳號管理」建立「操作員（Operator）」帳號，將檔案修改、啟動參數、帳號與插件更新等高權限保留給擁有者。
- **遠端存取方式**：若需從外網連入面板，建議在「HTTPS 憑證」設定 DuckDNS + Let's Encrypt 正式憑證，或搭配 Tailscale／ZeroTier 等內網穿透工具，避免直接暴露未加密環境。

---

## 授權條款

本專案採用 **[GNU General Public License v3.0 (GPL-3.0-or-later)](LICENSE)** 授權。你可以自由免費使用、架設與修改本專案；若對外散佈修改後的版本，請依 GPL-3.0 條款同樣公開原始碼並保留授權聲明。
