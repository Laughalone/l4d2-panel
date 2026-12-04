'use strict';

const assert = require('node:assert/strict');
const net = require('net');
const test = require('node:test');
const { encodePacket, decodePackets, rconExec, assertCommandAllowed } = require('../src/rcon');
const { parseStatus } = require('../src/status-parse');
const { parseRconPassword } = require('../src/servercfg');

test('encodes and decodes packets, including splits and unicode', () => {
  const packet = encodePacket(1, 2, 'hi');
  assert.equal(packet.readInt32LE(0), 12);
  assert.equal(packet.readInt32LE(4), 1);
  assert.equal(packet.readInt32LE(8), 2);
  assert.deepEqual([...packet.subarray(12)], [0x68, 0x69, 0, 0]);
  const decoded = decodePackets(packet);
  assert.equal(decoded.packets.length, 1);
  assert.equal(decoded.packets[0].body, 'hi');
  assert.equal(decoded.rest.length, 0);

  const partial = decodePackets(packet.subarray(0, 5));
  assert.equal(partial.packets.length, 0);
  const rest = decodePackets(Buffer.concat([partial.rest, packet.subarray(5)]));
  assert.equal(rest.packets[0].body, 'hi');

  const unicode = decodePackets(encodePacket(7, 0, '測試'));
  assert.equal(unicode.packets[0].body, '測試');
  const joined = Buffer.concat([encodePacket(1, 0, 'ab'), encodePacket(2, 0, 'cd')]);
  const both = decodePackets(joined);
  assert.deepEqual(both.packets.map((item) => item.body), ['ab', 'cd']);
  assert.throws(() => decodePackets(Buffer.from([9, 0, 0, 0])), /封包/);
});

function startMock(password) {
  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const decoded = decodePackets(buf);
      buf = decoded.rest;
      for (const packet of decoded.packets) {
        if (packet.type === 3) {
          const ok = packet.body === password;
          socket.write(encodePacket(packet.id, 0, ''));
          const auth = encodePacket(ok ? packet.id : -1, 2, '');
          socket.write(auth.subarray(0, 4));
          setTimeout(() => socket.write(auth.subarray(4)), 20);
        } else if (packet.type === 2) {
          const reply = packet.body === 'status'
            ? 'hostname: Test\nmap     : c1m1_hotel\nplayers : 1 (8 max)\n'
            : `ok:${packet.body}`;
          const mid = Math.max(1, Math.floor(reply.length / 2));
          socket.write(encodePacket(packet.id, 0, reply.slice(0, mid)));
          setTimeout(() => socket.write(encodePacket(packet.id, 0, reply.slice(mid))), 30);
        } else if (packet.type === 0) {
          setTimeout(() => socket.write(encodePacket(packet.id, 0, '')), 50);
        }
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('talks to a mock RCON server', async () => {
  const server = await startMock('secret');
  const port = server.address().port;
  try {
    const status = await rconExec({ host: '127.0.0.1', port, password: 'secret', timeoutMs: 2000, command: 'status' });
    assert.match(status, /hostname: Test/);
    assert.match(status, /c1m1_hotel/);
    const parsed = parseStatus(status);
    assert.equal(parsed.hostname, 'Test');
    assert.equal(parsed.map, 'c1m1_hotel');
    assert.equal(parsed.humans, 1);
    assert.equal(parsed.maxPlayers, 8);
    const echoed = await rconExec({ host: '127.0.0.1', port, password: 'secret', timeoutMs: 2000, command: 'echo hi' });
    assert.equal(echoed, 'ok:echo hi');
    await assert.rejects(
      rconExec({ host: '127.0.0.1', port, password: 'nope', timeoutMs: 2000, command: 'status' }),
      (err) => err.code === 'RCON_AUTH',
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('blocks server-stopping commands before connecting', async () => {
  for (const command of ['quit', '  EXIT', 'status; _restart', 'crash', 'shutdown']) {
    await assert.rejects(
      rconExec({ host: '127.0.0.1', port: 1, password: 'x', timeoutMs: 200, command }),
      (err) => err.code === 'RCON_DENIED',
    );
  }
  assert.doesNotThrow(() => assertCommandAllowed('sm plugins reload admin.smx'));
});

test('parses rcon_password and status players', () => {
  const cfg = [
    '// rcon_password "nope"',
    'hostname "x"',
    'rcon_password "secret one" // comment',
    'rcon_password second',
  ].join('\n');
  assert.equal(parseRconPassword(cfg), 'second');
  assert.equal(parseRconPassword('rcon_password "only pass"'), 'only pass');
  assert.equal(parseRconPassword('sv_rcon_password "no"'), null);
  assert.equal(parseRconPassword('sm_cvar rcon_password "from cvar"'), 'from cvar');
  assert.equal(parseRconPassword('sm_acvar rcon_password secret'), 'secret');
  assert.equal(parseRconPassword('// sm_cvar rcon_password nope'), null);
  assert.doesNotThrow(() => assertCommandAllowed('quit', { allowStop: true }));
  assert.throws(() => assertCommandAllowed('quit; status', { allowStop: true }), (err) => err.code === 'RCON_DENIED');
  const raw = [
    'hostname: 避難所',
    'map     : c8m1_apartment at: 0 x, 0 y, 0 z',
    'players : 2 humans, 1 bots (8 max)',
    '# userid name uniqueid connected ping loss state rate adr',
    '# 2 "Ada" STEAM_1:0:42 01:02 40 0 active 30000 10.0.0.8:27005',
    '#end',
  ].join('\n');
  const parsed = parseStatus(raw);
  assert.equal(parsed.hostname, '避難所');
  assert.equal(parsed.map, 'c8m1_apartment');
  assert.equal(parsed.humans, 2);
  assert.equal(parsed.bots, 1);
  assert.equal(parsed.maxPlayers, 8);
  assert.equal(parsed.players[0].name, 'Ada');
  assert.equal(parsed.players[0].uniqueid, 'STEAM_1:0:42');
  assert.equal(parsed.players[0].ping, '40');
});
