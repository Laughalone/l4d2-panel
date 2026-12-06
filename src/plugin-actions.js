'use strict';

const { assertPluginRel } = require('./safe-path');
const { PanelError } = require('./errors');

const ALLOWED_ACTIONS = new Set(['unload', 'load', 'reload', 'info']);

function pluginCommandName(rel) {
  const normalized = assertPluginRel(rel);
  return normalized.slice(0, -4);
}

function buildPluginCommand(action, rel) {
  if (typeof action !== 'string' || !ALLOWED_ACTIONS.has(action)) {
    throw new PanelError('不支援的插件指令動作。', 'PLUGIN_ACTION', 400);
  }
  const cmdName = pluginCommandName(rel);
  return `sm plugins ${action} ${cmdName}`;
}

function parseSmPluginInfo(output) {
  const text = typeof output === 'string' ? output.replace(/\r\n?/g, '\n').trim() : '';
  if (!text) return null;
  if (/is not loaded|not found|unable to find|no plugin/i.test(text) && !/^\s*Title\s*:/im.test(text)) {
    return null;
  }
  const fields = {};
  const KNOWN_KEYS = new Set([
    'filename', 'title', 'author', 'version', 'url', 'status', 'timestamp', 'reloads', 'load error', 'error',
  ]);
  for (const rawLine of text.split('\n')) {
    if (/^L\s+\d{2}\/\d{2}\/\d{4}\s+-\s+/.test(rawLine)) continue;
    const m = /^\s*([A-Za-z][A-Za-z0-9 _-]{0,30})\s*:\s*(.*)$/.exec(rawLine);
    if (!m) continue;
    const key = m[1].trim().toLowerCase();
    const val = m[2].trim();
    if (val && KNOWN_KEYS.has(key)) fields[key] = val;
  }
  if (!fields.title && !fields.author && !fields.version && !fields.url && !fields.filename) {
    return null;
  }
  let name = fields.title || null;
  let description = null;
  if (name) {
    const paren = /^(.+?)\s+\(([^()]+)\)$/.exec(name);
    if (paren) {
      name = paren[1].trim();
      description = paren[2].trim();
    }
  }
  return {
    found: true,
    source: 'rcon',
    name,
    author: fields.author || null,
    description,
    version: fields.version || null,
    url: fields.url || null,
    status: fields.status || null,
    timestamp: fields.timestamp || null,
    reloads: fields.reloads || null,
    loadError: fields['load error'] || fields.error || null,
    resolved: {
      name: true,
      author: true,
      description: true,
      version: true,
      url: true,
    },
  };
}

module.exports = {
  pluginCommandName,
  buildPluginCommand,
  parseSmPluginInfo,
};
