'use strict';

const { assertPluginRel } = require('./safe-path');
const { PanelError } = require('./errors');

const ALLOWED_ACTIONS = new Set(['unload', 'load', 'reload']);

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

module.exports = {
  pluginCommandName,
  buildPluginCommand,
};
