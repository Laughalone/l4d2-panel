'use strict';

const fs = require('fs/promises');
const { PanelError } = require('./errors');

const MAX_REASON_LENGTH = 80;
const MAX_BAN_MINUTES = 5256000;

function isBotPlayer(player) {
  return String(player?.uniqueid || '').trim().toUpperCase() === 'BOT';
}

function parseUserId(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new PanelError('玩家編號（userid）不合法。', 'PLAYER_USERID', 400);
  }
  return value;
}

function parseBanMinutes(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_BAN_MINUTES) {
    throw new PanelError('封禁時間必須是非負整數（分鐘，0 為永久）。', 'PLAYER_MINUTES', 400);
  }
  return value;
}

function sanitizeReason(value) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string') {
    throw new PanelError('原因必須是文字。', 'PLAYER_REASON', 400);
  }
  if (/["\;\x00-\x1f\x7f]/.test(value)) {
    throw new PanelError('原因不可包含引號、分號、換行或控制字元。', 'PLAYER_REASON', 400);
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_REASON_LENGTH) {
    throw new PanelError(`原因最多 ${MAX_REASON_LENGTH} 個字元。`, 'PLAYER_REASON', 400);
  }
  return trimmed;
}

function findHumanPlayer(players, userid) {
  const list = Array.isArray(players) ? players : [];
  const player = list.find((item) => item && item.userid === userid);
  if (!player) {
    throw new PanelError('在目前線上玩家清單中找不到該玩家，請先重新整理狀態。', 'PLAYER_NOT_FOUND', 404);
  }
  if (isBotPlayer(player)) {
    throw new PanelError('無法對電腦玩家（BOT）執行此操作。', 'PLAYER_BOT', 400);
  }
  return player;
}

async function hasSourceModPlugin(pluginsDir, pluginFileName) {
  if (!pluginsDir || !pluginFileName) return false;
  try {
    const entries = await fs.readdir(pluginsDir, { withFileTypes: true });
    const target = pluginFileName.toLowerCase();
    return entries.some((entry) => !entry.isDirectory() && entry.name.toLowerCase() === target);
  } catch {
    return false;
  }
}

function buildKickCommands({ userid, reason = '', hasSourceMod = true }) {
  const id = parseUserId(userid);
  const cleanReason = sanitizeReason(reason);
  if (hasSourceMod) {
    return [cleanReason ? `sm_kick #${id} "${cleanReason}"` : `sm_kick #${id}`];
  }
  return [cleanReason ? `kickid ${id} ${cleanReason}` : `kickid ${id}`];
}

function buildBanCommands({ userid, minutes, reason = '', hasSourceMod = true }) {
  const id = parseUserId(userid);
  const mins = parseBanMinutes(minutes);
  const cleanReason = sanitizeReason(reason);
  if (hasSourceMod) {
    return [cleanReason ? `sm_ban #${id} ${mins} "${cleanReason}"` : `sm_ban #${id} ${mins}`];
  }
  return [`banid ${mins} ${id}`, 'writeid'];
}

module.exports = {
  MAX_REASON_LENGTH,
  MAX_BAN_MINUTES,
  isBotPlayer,
  parseUserId,
  parseBanMinutes,
  sanitizeReason,
  findHumanPlayer,
  hasSourceModPlugin,
  buildKickCommands,
  buildBanCommands,
};
