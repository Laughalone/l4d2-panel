'use strict';

const crypto = require('crypto');
const net = require('net');
const { RconError } = require('./errors');

const SERVERDATA_RESPONSE_VALUE = 0;
const SERVERDATA_AUTH_RESPONSE = 2;
const SERVERDATA_EXECCOMMAND = 2;
const SERVERDATA_AUTH = 3;

const DENY = new Set(['quit', 'exit', '_restart', 'crash', 'shutdown']);

function encodePacket(id, type, body) {
  const bodyBuf = Buffer.from(String(body), 'utf8');
  const size = 4 + 4 + bodyBuf.length + 2;
  const buf = Buffer.alloc(4 + size);
  buf.writeInt32LE(size, 0);
  buf.writeInt32LE(id, 4);
  buf.writeInt32LE(type, 8);
  bodyBuf.copy(buf, 12);
  return buf;
}

function decodePackets(buffer) {
  const packets = [];
  let offset = 0;
  while (buffer.length - offset >= 4) {
    const size = buffer.readInt32LE(offset);
    if (size < 10 || size > 65536) throw new RconError('RCON 封包長度不合法。', 'RCON_PACKET', 502);
    if (buffer.length - offset < 4 + size) break;
    const id = buffer.readInt32LE(offset + 4);
    const type = buffer.readInt32LE(offset + 8);
    const bodyStart = offset + 12;
    const bodyEnd = offset + 4 + size - 2;
    const body = buffer.toString('utf8', bodyStart, Math.max(bodyStart, bodyEnd));
    packets.push({ id, type, body });
    offset += 4 + size;
  }
  return { packets, rest: Buffer.from(buffer.subarray(offset)) };
}

function assertCommandAllowed(command, options = {}) {
  if (typeof command !== 'string' || !command.trim()) {
    throw new RconError('請輸入指令。', 'RCON_EMPTY', 400);
  }
  if (command.length > 1000 || /[\r\n\0]/.test(command)) {
    throw new RconError('指令過長或含有不允許的字元。', 'RCON_DENIED', 400);
  }
  if (options.allowStop === true && command.trim().toLowerCase() === 'quit') return;
  for (const part of command.split(';')) {
    const token = part.trim().split(/\s+/)[0];
    if (token && DENY.has(token.toLowerCase())) {
      throw new RconError('此面板不允許關閉或重啟 srcds（quit、exit、_restart、crash、shutdown）。', 'RCON_DENIED', 400);
    }
  }
}

function distinctIds(count) {
  const ids = new Set();
  while (ids.size < count) ids.add(crypto.randomInt(1, 0x3fffffff));
  return [...ids];
}

class PacketStream {
  constructor(socket) {
    this.buf = Buffer.alloc(0);
    this.queue = [];
    this.waiter = null;
    this.closed = null;
    socket.on('data', (chunk) => {
      try {
        this.buf = Buffer.concat([this.buf, chunk]);
        if (this.buf.length > 1024 * 1024) throw new RconError('RCON 回應過大。', 'RCON_PACKET', 502);
        const decoded = decodePackets(this.buf);
        this.buf = decoded.rest;
        this.queue.push(...decoded.packets);
      } catch (err) {
        this.closed = err;
      }
      if (this.waiter) this.waiter();
    });
    const close = (err) => {
      this.closed = this.closed || err || new RconError('RCON 連線已關閉。', 'RCON_CLOSED', 502);
      if (this.waiter) this.waiter();
    };
    socket.on('error', close);
    socket.on('close', () => close());
  }

  readUntil(pred, timeoutMs) {
    return new Promise((resolve, reject) => {
      const collected = [];
      let done = false;
      const finish = (err, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.waiter = null;
        if (err) reject(err);
        else resolve(value);
      };
      const timer = setTimeout(() => finish(new RconError('RCON 等待回應逾時。', 'RCON_TIMEOUT', 504)), timeoutMs);
      const pump = () => {
        while (this.queue.length) collected.push(this.queue.shift());
        if (pred(collected)) return finish(null, collected);
        if (this.closed) {
          const err = this.closed instanceof Error ? this.closed : new RconError('RCON 連線已關閉。', 'RCON_CLOSED', 502);
          return finish(err);
        }
        return undefined;
      };
      this.waiter = pump;
      pump();
    });
  }
}

function connectTcp({ host, port, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new RconError('RCON 連線逾時。', 'RCON_TIMEOUT', 504));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.setNoDelay(true);
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      if (err.code === 'ECONNREFUSED') {
        reject(new RconError('RCON 連線被拒絕。伺服器可能未啟動。面板不會嘗試啟動 srcds。', 'RCON_CONNECT', 502));
        return;
      }
      reject(new RconError(`無法連線至 RCON：${err.message}`, 'RCON_CONNECT', 502));
    });
  });
}

async function rconExec({ host, port, password, timeoutMs = 8000, command, allowStop = false }) {
  assertCommandAllowed(command, { allowStop });
  if (typeof password !== 'string' || !password) {
    throw new RconError('尚未設定 RCON 密碼。', 'RCON_PASSWORD', 500);
  }
  const socket = await connectTcp({ host, port, timeoutMs });
  const stream = new PacketStream(socket);
  try {
    const [authId, execId, mirrorId] = distinctIds(3);
    socket.write(encodePacket(authId, SERVERDATA_AUTH, password));
    let authPackets;
    try {
      authPackets = await stream.readUntil(
        (list) => list.some((packet) => packet.type === SERVERDATA_AUTH_RESPONSE && (packet.id === authId || packet.id === -1)),
        timeoutMs,
      );
    } catch {
      throw new RconError('RCON 認證逾時或連線中斷。', 'RCON_AUTH', 502);
    }
    const auth = authPackets.find((packet) => packet.type === SERVERDATA_AUTH_RESPONSE);
    if (!auth || auth.id === -1) throw new RconError('RCON 認證失敗，請檢查密碼。', 'RCON_AUTH', 502);
    socket.write(Buffer.concat([
      encodePacket(execId, SERVERDATA_EXECCOMMAND, command),
      encodePacket(mirrorId, SERVERDATA_RESPONSE_VALUE, ''),
    ]));
    const packets = await stream.readUntil((list) => list.some((packet) => packet.id === mirrorId), timeoutMs);
    return packets
      .filter((packet) => packet.id === execId && packet.type === SERVERDATA_RESPONSE_VALUE)
      .map((packet) => packet.body)
      .join('');
  } finally {
    socket.destroy();
  }
}

module.exports = {
  SERVERDATA_RESPONSE_VALUE,
  SERVERDATA_AUTH_RESPONSE,
  SERVERDATA_EXECCOMMAND,
  SERVERDATA_AUTH,
  encodePacket,
  decodePackets,
  assertCommandAllowed,
  rconExec,
};
