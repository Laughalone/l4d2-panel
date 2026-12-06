'use strict';

const fsp = require('fs/promises');
const path = require('path');
const { PanelError } = require('./errors');
const { isInside } = require('./safe-path');
const { createMutex } = require('./mutex');
const { atomicWrite } = require('./atomic');

const SERVER_CFG_FIELDS = [
  { key: 'hostname', label: '伺服器名稱', group: 'basic', type: 'text', secret: false },
  { key: 'sv_password', label: '房間連線密碼（留空表示不設密碼）', group: 'basic', type: 'password', secret: true },
  { key: 'rcon_password', label: 'RCON 密碼（留空表示保留原密碼不變更）', group: 'basic', type: 'password', secret: true, keepOnEmpty: true },
  { key: 'sv_steamgroup', label: 'Steam 群組 ID', group: 'lobby', type: 'text', secret: false },
  { key: 'sv_steamgroup_exclusive', label: '僅限群組大廳', group: 'lobby', type: 'bool', secret: false },
  { key: 'sv_allow_lobby_connect_only', label: '僅允許透過大廳連線', group: 'lobby', type: 'bool', secret: false },
  { key: 'sv_region', label: '伺服器地區代碼（0=美東, 4=亞洲, 255=全球）', group: 'lobby', type: 'text', secret: false },
  { key: 'sv_lan', label: '僅限區域網路（sv_lan）', group: 'lobby', type: 'bool', secret: false },
  { key: 'mp_gamemode', label: '預設遊戲模式（coop / realism / versus / survival）', group: 'gameplay', type: 'text', secret: false },
  { key: 'z_difficulty', label: '預設難度（Easy / Normal / Hard / Impossible）', group: 'gameplay', type: 'text', secret: false },
  { key: 'sv_gametypes', label: '允許模式（sv_gametypes）', group: 'gameplay', type: 'text', secret: false },
  { key: 'sv_consistency', label: '檔案一致性檢查（sv_consistency）', group: 'gameplay', type: 'bool', secret: false },
  { key: 'sv_hibernate_when_empty', label: '無人時休眠（建議設 0 以保持 RCON 連線）', group: 'gameplay', type: 'bool', secret: false },
];

const FIELD_MAP = new Map(SERVER_CFG_FIELDS.map((f) => [f.key, f]));

function sanitizeCfgValue(raw) {
  const s = String(raw == null ? '' : raw);
  if (/[\r\n\0]/.test(s)) {
    throw new PanelError('設定值不可包含換行或控制字元。', 'CFG_VALUE', 400);
  }
  if (s.includes('"')) {
    throw new PanelError('設定值不可包含雙引號（"）。', 'CFG_VALUE', 400);
  }
  if (s.length > 256) {
    throw new PanelError('設定值長度超過上限（256 字元）。', 'CFG_VALUE', 400);
  }
  return s;
}

function parseServerCfgValues(text) {
  const raw = String(text || '').replace(/^\uFEFF/, '');
  const lines = raw.split(/\r?\n/);
  const values = {};
  const lineIndex = {};
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const m = /^(\s*)([a-z0-9_]+)(\s+)(?:"([^"]*)"|([^\s/]+))(.*)$/i.exec(line);
    if (!m) continue;
    const key = m[2].toLowerCase();
    if (!FIELD_MAP.has(key)) continue;
    values[key] = m[4] !== undefined ? m[4] : m[5];
    lineIndex[key] = i;
  }
  return { values, lineIndex };
}

function applyServerCfgUpdates(originalText, updates) {
  const hadBom = originalText.startsWith('\uFEFF');
  const body = hadBom ? originalText.slice(1) : originalText;
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const lines = body.length > 0 ? body.split(/\r?\n/) : [];
  const { lineIndex } = parseServerCfgValues(originalText);

  for (const [rawKey, rawVal] of Object.entries(updates || {})) {
    const key = String(rawKey || '').toLowerCase();
    const spec = FIELD_MAP.get(key);
    if (!spec) continue;
    const val = sanitizeCfgValue(rawVal);
    if (spec.keepOnEmpty && val === '') continue;

    const formattedVal = `"${val}"`;
    if (Object.prototype.hasOwnProperty.call(lineIndex, key)) {
      const idx = lineIndex[key];
      const orig = lines[idx];
      const m = /^(\s*)([a-z0-9_]+)(\s+)(?:"[^"]*"|[^\s/]+)(.*)$/i.exec(orig);
      if (m) {
        lines[idx] = `${m[1]}${m[2]}${m[3]}${formattedVal}${m[4]}`;
      } else {
        lines[idx] = `${key} ${formattedVal}`;
      }
    } else if (val !== '') {
      lines.push(`${key} ${formattedVal}`);
      lineIndex[key] = lines.length - 1;
    }
  }

  let out = lines.join(eol);
  if (out.length > 0 && !out.endsWith(eol)) out += eol;
  return hadBom ? `\uFEFF${out}` : out;
}

function createServerCfgService({ paths, backups, audit }) {
  const mutex = createMutex();
  const cfgRel = 'cfg/server.cfg';
  const cfgAbs = path.resolve(paths.gameDir, 'cfg', 'server.cfg');

  async function read({ includeSecrets = false } = {}) {
    if (!isInside(paths.gameDir, cfgAbs)) {
      throw new PanelError('server.cfg 路徑超出遊戲目錄。', 'PATH_ESCAPE', 400);
    }
    let exists = false;
    let raw = '';
    try {
      const st = await fsp.lstat(cfgAbs);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new PanelError('cfg/server.cfg 不是一般檔案。', 'CFG_INVALID', 400);
      }
      exists = true;
      raw = await fsp.readFile(cfgAbs, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }

    const { values } = parseServerCfgValues(raw);
    const outValues = {};
    for (const f of SERVER_CFG_FIELDS) {
      const v = Object.prototype.hasOwnProperty.call(values, f.key) ? values[f.key] : '';
      if (f.secret && !includeSecrets) {
        outValues[f.key] = v ? '***' : '';
      } else if (f.keepOnEmpty) {
        // Never echo rcon_password value back in plain text; only expose whether it is set
        outValues[f.key] = '';
      } else {
        outValues[f.key] = v;
      }
    }
    return {
      exists,
      rel: cfgRel,
      fields: SERVER_CFG_FIELDS,
      values: outValues,
      hasRconPassword: Boolean(values.rcon_password),
      hasSvPassword: Boolean(values.sv_password),
    };
  }

  async function save(updates, { user = '' } = {}) {
    if (!updates || typeof updates !== 'object') {
      throw new PanelError('請提供要儲存的 server.cfg 欄位。', 'CFG_BODY', 400);
    }
    return mutex(async () => {
      if (!isInside(paths.gameDir, cfgAbs)) {
        throw new PanelError('server.cfg 路徑超出遊戲目錄。', 'PATH_ESCAPE', 400);
      }
      let existing = '';
      let existed = false;
      try {
        const st = await fsp.lstat(cfgAbs);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new PanelError('cfg/server.cfg 不是一般檔案。', 'CFG_INVALID', 400);
        }
        existing = await fsp.readFile(cfgAbs, 'utf8');
        existed = true;
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }

      const nextText = applyServerCfgUpdates(existing, updates);
      await fsp.mkdir(path.dirname(cfgAbs), { recursive: true });
      let backupId = null;
      if (existed && backups && typeof backups.add === 'function') {
        const bk = await backups.add({
          kind: 'server-cfg',
          gameRel: cfgRel,
          user,
          sourceAbs: cfgAbs,
        });
        if (bk) backupId = bk.id;
      }
      await atomicWrite(cfgAbs, nextText);

      if (audit) {
        const changedKeys = Object.keys(updates).filter((k) => FIELD_MAP.has(k.toLowerCase()));
        await audit.write({
          user,
          action: 'server_cfg.save',
          ok: true,
          detail: { keys: changedKeys, backupId },
        });
      }

      return {
        ok: true,
        backupId,
        ...(await read({ includeSecrets: true })),
      };
    });
  }

  return {
    read,
    save,
  };
}

module.exports = {
  SERVER_CFG_FIELDS,
  parseServerCfgValues,
  applyServerCfgUpdates,
  createServerCfgService,
};
