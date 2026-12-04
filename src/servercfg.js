'use strict';

function parseRconPassword(text) {
  let found = null;
  let seen = false;
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('//')) continue;
    const match = trimmed.match(/^(?:(?:sm_cvar|sm_acvar)\s+)?(?:"rcon_password"|rcon_password)\s+(?:"([^"]*)"|(\S+))\s*(?:\/\/.*)?$/i);
    if (!match) continue;
    seen = true;
    found = match[1] != null ? match[1] : match[2];
  }
  if (!seen) return null;
  return found || null;
}

module.exports = { parseRconPassword };
