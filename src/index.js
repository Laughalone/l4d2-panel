'use strict';

const { loadConfig } = require('./config');
const { buildContext, listen } = require('./server');
const fs = require('fs');
const path = require('path');
const { detectWindowMode, writeRuntimeStamp, schedulePanelExit } = require('./update/restart');

async function main() {
  const config = loadConfig();
  const ctx = await buildContext(config);
  const windowMode = detectWindowMode();
  const runtimeFile = path.join(ctx.paths.dataDir, 'panel-runtime.json');
  await writeRuntimeStamp(runtimeFile, {
    version: ctx.version,
    windowMode,
  });
  let server;
  ctx.requestPanelRestart = () => {
    try {
      fs.writeFileSync(runtimeFile, `${JSON.stringify({
        pid: process.pid,
        version: ctx.version,
        windowMode,
        exiting: true,
        at: new Date().toISOString(),
      })}\n`);
    } catch {
      // The updater can still see the process id from the manifest.
    }
    schedulePanelExit(server);
  };
  const listened = await listen(ctx);
  server = listened.server;
  const tls = listened.tls;
  if (ctx.updates) ctx.updates.setListenPort(server.address().port);
  const address = server.address();
  const shownHost = config.host === '0.0.0.0' ? '127.0.0.1' : config.host;
  console.log(`L4D2 面板已啟動：https://${shownHost}:${address.port}`);
  console.log(`版本：${ctx.version}（${windowMode === 'hidden' ? '隱藏視窗' : '顯示視窗'}）`);
  console.log(`遊戲目錄：${ctx.paths.gameDir}`);
  console.log(`RCON：${config.server.rcon.host}:${config.server.rcon.port}`);
  const tlsDesc = tls.source === 'le-production'
    ? "Let's Encrypt 正式憑證"
    : tls.source === 'le-staging'
      ? "Let's Encrypt 測試憑證"
      : (tls.generated ? '本次產生的自簽憑證' : '使用既有憑證');
  console.log(`TLS：${tlsDesc}`);
  if (config.server.rcon.password) console.log('RCON 密碼來源：設定檔');
  else if (config.server.rcon.autoReadFromServerCfg) console.log('RCON 密碼來源：cfg/server.cfg（自動讀取）');
  if (config.meta.usingExample) {
    console.warn('警告：找不到 config.json，目前套用 config.example.json。請複製後再修改路徑與 RCON。');
  }
  if (!ctx.users.hasUsers()) {
    console.warn('警告：尚未設定密碼。請執行 npm run set-password -- admin');
  }
  console.log('可從總覽啟動 srcds（獨立視窗，面板關閉後仍繼續跑）。主控台仍拒絕 quit，請用停止按鈕。');
  if (ctx.runtime && typeof ctx.runtime.holdAutoStart === 'function') {
    ctx.runtime.holdAutoStart();
  }
  const autoStartDone = ctx.autoStart.runOnce().catch((err) => {
    console.error(`自動啟動失敗：${err.message || err}`);
  });
  Promise.resolve(autoStartDone).finally(() => {
    if (ctx.runtime && typeof ctx.runtime.releaseAutoStartHold === 'function') {
      ctx.runtime.releaseAutoStartHold();
    }
  });
  if (ctx.runtime && typeof ctx.runtime.startWatchdog === 'function') {
    try {
      ctx.runtime.startWatchdog();
    } catch (err) {
      console.error(`伺服器監控啟動失敗：${err.message || err}`);
    }
  }
  if (ctx.logs) {
    try {
      ctx.logs.startRetention();
    } catch (err) {
      console.error(`自動清除日誌啟動失敗：${err.message || err}`);
    }
  }
  if (ctx.updates) ctx.updates.start();
  if (ctx.tls) {
    try {
      ctx.tls.start();
    } catch (err) {
      console.error(`TLS 背景任務啟動失敗：${err.message || err}`);
    }
  }
  if (ctx.publicStatus) {
    try {
      ctx.publicStatus.start();
    } catch (err) {
      console.error(`公開狀態背景輪詢啟動失敗：${err.message || err}`);
    }
  }
  const shutdown = () => schedulePanelExit(server);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}

module.exports = { main };
