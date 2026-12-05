'use strict';

function looksLikeAdr(token) {
  return token.includes(':') || token.includes('.');
}

function assignRateAndAdr(extra) {
  let rate = '';
  let adr = '';
  if (extra.length >= 2) {
    if (looksLikeAdr(extra[0])) {
      adr = extra[0];
    } else {
      rate = extra[0];
      adr = extra[1];
    }
  } else if (extra.length === 1) {
    if (looksLikeAdr(extra[0]) || !/^\d+$/.test(extra[0])) {
      adr = extra[0];
    } else {
      rate = extra[0];
    }
  }
  return { rate, adr };
}

function parsePlayerLine(trimmed) {
  if (!trimmed.startsWith('#')) return null;
  if (/^#\s*userid\b/i.test(trimmed) || /^#end\b/i.test(trimmed)) return null;
  const match = trimmed.match(/^#\s*(\d+)(?:\s+\d+)?\s+"(.*)"\s+(.+)$/);
  if (!match) return null;
  const userid = Number(match[1]);
  const name = match[2];
  const tokens = match[3].trim().split(/\s+/);
  const uniqueid = tokens[0] || '';
  if (!uniqueid) return null;
  const tail = tokens.slice(1);

  let connected = '';
  let ping = '';
  let loss = '';
  let state = '';
  let rate = '';
  let adr = '';

  if (tail.length >= 4 && /^\d+$/.test(tail[1]) && /^\d+$/.test(tail[2])) {
    connected = tail[0];
    ping = tail[1];
    loss = tail[2];
    state = tail[3];
    ({ rate, adr } = assignRateAndAdr(tail.slice(4)));
  } else if (tail.length === 1) {
    state = tail[0];
  } else if (tail.length === 2) {
    if (/^\d+:\d{2}(?::\d{2})?$/.test(tail[0])) {
      connected = tail[0];
      state = tail[1];
    } else {
      state = tail[0];
      ({ rate, adr } = assignRateAndAdr(tail.slice(1)));
    }
  } else if (tail.length === 3) {
    if (/^\d+:\d{2}(?::\d{2})?$/.test(tail[0]) && /^\d+$/.test(tail[1]) && /^\d+$/.test(tail[2])) {
      connected = tail[0];
      ping = tail[1];
      loss = tail[2];
    } else {
      state = tail[0];
      ({ rate, adr } = assignRateAndAdr(tail.slice(1)));
    }
  }

  return { userid, name, uniqueid, connected, ping, loss, state, rate, adr };
}

function parseStatus(raw) {
  const text = String(raw || '');
  const result = {
    hostname: '',
    map: '',
    playersLine: '',
    humans: null,
    bots: null,
    maxPlayers: null,
    players: [],
    raw: text,
  };
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    let match;
    if ((match = trimmed.match(/^hostname\s*:\s*(.*)$/i))) {
      result.hostname = match[1].trim();
    } else if ((match = trimmed.match(/^map\s*:\s*([A-Za-z0-9_]+)/i))) {
      result.map = match[1];
    } else if ((match = trimmed.match(/^players\s*:\s*(.*)$/i))) {
      result.playersLine = match[1].trim();
      const humans = match[1].match(/(\d+)\s+humans?/i);
      const bots = match[1].match(/(\d+)\s+bots?/i);
      const simple = match[1].match(/(\d+)\s*\(\s*(\d+)\s*max/i);
      const max = match[1].match(/(\d+)\s*max/i);
      if (humans) result.humans = Number(humans[1]);
      if (bots) result.bots = Number(bots[1]);
      if (simple && result.humans == null) result.humans = Number(simple[1]);
      if (simple) result.maxPlayers = Number(simple[2]);
      else if (max) result.maxPlayers = Number(max[1]);
    } else {
      const player = parsePlayerLine(trimmed);
      if (player) result.players.push(player);
    }
  }
  return result;
}

module.exports = { parseStatus };
