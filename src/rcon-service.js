'use strict';

const fs = require('fs/promises');
const path = require('path');
const { parseRconPassword } = require('./servercfg');
const { rconExec, assertCommandAllowed } = require('./rcon');
const { createQueue } = require('./queue');
const { RconError } = require('./errors');

function createRconService({ config, paths, rconExecImpl }) {
  const execImpl = rconExecImpl || rconExec;
  const enqueue = createQueue(config.limits.rconQueue || 8, () => new RconError('RCON 忙碌中，請稍後再試。', 'RCON_BUSY', 429));
  let cache = null;

  async function password() {
    if (config.server.rcon.password) return config.server.rcon.password;
    if (!config.server.rcon.autoReadFromServerCfg) {
      throw new RconError('尚未設定 RCON 密碼。', 'RCON_PASSWORD', 500);
    }
    if (cache && Date.now() - cache.at < 30000) return cache.password;
    let text;
    try {
      text = await fs.readFile(path.join(paths.cfg, 'server.cfg'), 'utf8');
    } catch {
      throw new RconError('無法讀取 cfg/server.cfg 以取得 rcon_password。', 'RCON_PASSWORD', 500);
    }
    const found = parseRconPassword(text);
    if (!found) throw new RconError('server.cfg 中找不到 rcon_password。', 'RCON_PASSWORD', 500);
    cache = { at: Date.now(), password: found };
    return found;
  }

  function exec(command, options = {}) {
    const allowStop = options.allowStop === true;
    assertCommandAllowed(command, { allowStop });
    return enqueue(async () => execImpl({
      host: config.server.rcon.host,
      port: config.server.rcon.port,
      password: await password(),
      timeoutMs: config.server.rcon.timeoutMs,
      command,
      allowStop,
    }));
  }

  return { exec };
}

module.exports = { createRconService };
