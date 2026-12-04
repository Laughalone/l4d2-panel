'use strict';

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
    } else if ((match = trimmed.match(/^#\s+\d+\s+"([^"]*)"\s+(\S+)\s+(\S+)\s+(\d+)\s+(\d+)\s+(\S+)(?:\s+(\S+))?(?:\s+(\S+))?/))) {
      result.players.push({
        name: match[1],
        uniqueid: match[2],
        connected: match[3],
        ping: match[4],
        loss: match[5],
        state: match[6],
        rate: match[7] || '',
        adr: match[8] || '',
      });
    }
  }
  return result;
}

module.exports = { parseStatus };
