'use strict';

const { loadConfig } = require('./config');
const { buildContext, listen } = require('./server');
const { detectWindowMode, writeRuntimeStamp } = require('./update/restart');

async function main() {
  const config = loadConfig();
  const ctx = await buildContext(config);
  const windowMode = detectWindowMode();
  await writeRuntimeStamp(require('path').join(ctx.paths.dataDir, 'panel-runtime.json'), {
    version: ctx.version,
    windowMode,
  });
  let server;
  ctx.requestPanelRestart = () => {
    const done = () => process.exit(0);
    if (server) {
      server.close(done);
      setTimeout(done, 2000).unref();
    } else {
      done();
    }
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
  console.log(`TLS：${tls.generated ? '本次產生的自簽憑證' : '使用既有憑證'}`);
  if (config.server.rcon.password) console.log('RCON 密碼來源：設定檔');
  else if (config.server.rcon.autoReadFromServerCfg) console.log('RCON 密碼來源：cfg/server.cfg（自動讀取）');
  if (config.meta.usingExample) {
    console.warn('警告：找不到 config.json，目前套用 config.example.json。請複製後再修改路徑與 RCON。');
  }
  if (!ctx.users.hasUsers()) {
    console.warn('警告：尚未設定密碼。請執行 npm run set-password -- admin');
  }
  console.log('可從總覽啟動 srcds（獨立視窗，面板關閉後仍繼續跑）。主控台仍拒絕 quit，請用停止按鈕。');
  ctx.autoStart.runOnce().catch((err) => {
    console.error(`自動啟動失敗：${err.message || err}`);
  });
  if (ctx.updates) ctx.updates.start();
  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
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
