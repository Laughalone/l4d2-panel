'use strict';

const fs = require('fs');

const METADATA_MARKER = Buffer.from('\xab\xcd\xefMaxMind.com', 'latin1');
const DATA_SEPARATOR_SIZE = 16;

function parseIpv4Bits(ip) {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  const bits = new Uint8Array(32);
  for (let i = 0; i < 4; i += 1) {
    const byte = parts[i];
    for (let b = 0; b < 8; b += 1) {
      bits[i * 8 + b] = (byte >> (7 - b)) & 1;
    }
  }
  return bits;
}

function parseIpv6Bits(ip) {
  let s = String(ip || '').trim().toLowerCase();
  if (!s.includes(':')) return null;
  // Handle embedded IPv4 suffix (e.g. ::ffff:192.0.2.1)
  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = tail.split('.').map((p) => Number(p));
    if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const bits = new Uint8Array(128);
  for (let i = 0; i < 8; i += 1) {
    if (!/^[0-9a-f]{1,4}$/.test(groups[i])) return null;
    const val = parseInt(groups[i], 16);
    for (let b = 0; b < 16; b += 1) {
      bits[i * 16 + b] = (val >> (15 - b)) & 1;
    }
  }
  return bits;
}

function decodeUint(buf, offset, size) {
  let val = 0;
  for (let i = 0; i < size; i += 1) {
    val = (val * 256) + buf[offset + i];
  }
  return val;
}

function decodeValue(buf, baseOffset, offset, depth = 0) {
  if (depth > 32 || offset < 0 || offset >= buf.length) {
    return { value: null, next: buf.length };
  }
  const ctrl = buf[offset];
  let type = ctrl >> 5;
  let cursor = offset + 1;

  // Pointer (type === 1)
  if (type === 1) {
    const ptrSize = (ctrl >> 3) & 0x03;
    const vv = ctrl & 0x07;
    let ptr = 0;
    if (ptrSize === 0) {
      ptr = (vv << 8) | buf[cursor];
      cursor += 1;
    } else if (ptrSize === 1) {
      ptr = ((vv << 16) | (buf[cursor] << 8) | buf[cursor + 1]) + 2048;
      cursor += 2;
    } else if (ptrSize === 2) {
      ptr = ((vv << 24) | (buf[cursor] << 16) | (buf[cursor + 1] << 8) | buf[cursor + 2]) + 526336;
      cursor += 3;
    } else {
      ptr = decodeUint(buf, cursor, 4);
      cursor += 4;
    }
    const deref = decodeValue(buf, baseOffset, baseOffset + ptr, depth + 1);
    return { value: deref.value, next: cursor };
  }

  // Extended type (type === 0)
  if (type === 0) {
    type = buf[cursor] + 7;
    cursor += 1;
  }

  let size = ctrl & 0x1f;
  if (size === 29) {
    size = 29 + buf[cursor];
    cursor += 1;
  } else if (size === 30) {
    size = 285 + buf.readUInt16BE(cursor);
    cursor += 2;
  } else if (size === 31) {
    size = 65821 + ((buf[cursor] << 16) | (buf[cursor + 1] << 8) | buf[cursor + 2]);
    cursor += 3;
  }

  switch (type) {
    case 2: // UTF-8 string
      return { value: buf.toString('utf8', cursor, cursor + size), next: cursor + size };
    case 3: // double
      return { value: buf.readDoubleBE(cursor), next: cursor + size };
    case 4: // bytes
      return { value: buf.subarray(cursor, cursor + size), next: cursor + size };
    case 5: // uint16
    case 6: // uint32
    case 9: // uint64
    case 10: // uint128
      return { value: decodeUint(buf, cursor, size), next: cursor + size };
    case 7: { // map
      const obj = {};
      let pos = cursor;
      for (let i = 0; i < size; i += 1) {
        const k = decodeValue(buf, baseOffset, pos, depth + 1);
        const v = decodeValue(buf, baseOffset, k.next, depth + 1);
        if (typeof k.value === 'string') obj[k.value] = v.value;
        pos = v.next;
      }
      return { value: obj, next: pos };
    }
    case 8: // int32
      return { value: size > 0 ? buf.readIntBE(cursor, size) : 0, next: cursor + size };
    case 11: { // array
      const arr = [];
      let pos = cursor;
      for (let i = 0; i < size; i += 1) {
        const item = decodeValue(buf, baseOffset, pos, depth + 1);
        arr.push(item.value);
        pos = item.next;
      }
      return { value: arr, next: pos };
    }
    case 14: // boolean
      return { value: size !== 0, next: cursor };
    case 15: // float
      return { value: buf.readFloatBE(cursor), next: cursor + size };
    default:
      return { value: null, next: cursor + size };
  }
}

function openMmdbCountryReader(filePath) {
  const buf = fs.readFileSync(filePath);
  const markerIdx = buf.lastIndexOf(METADATA_MARKER);
  if (markerIdx < 0) throw new Error('Invalid MMDB file: missing metadata marker');

  const metaStart = markerIdx + METADATA_MARKER.length;
  const meta = decodeValue(buf, metaStart, metaStart).value;
  if (!meta || typeof meta !== 'object') throw new Error('Invalid MMDB metadata');

  const nodeCount = Number(meta.node_count);
  const recordSize = Number(meta.record_size);
  const ipVersion = Number(meta.ip_version) || 4;
  if (!Number.isInteger(nodeCount) || nodeCount <= 0 || ![24, 28, 32].includes(recordSize)) {
    throw new Error('Unsupported MMDB parameters');
  }

  const nodeByteSize = (recordSize * 2) / 8;
  const searchTreeSize = nodeCount * nodeByteSize;
  const dataSectionStart = searchTreeSize + DATA_SEPARATOR_SIZE;

  function readNode(nodeNumber, bit) {
    const base = nodeNumber * nodeByteSize;
    if (recordSize === 24) {
      const off = base + (bit ? 3 : 0);
      return (buf[off] << 16) | (buf[off + 1] << 8) | buf[off + 2];
    }
    if (recordSize === 28) {
      const mid = buf[base + 3];
      if (bit === 0) {
        return (((mid & 0xf0) << 20) | (buf[base] << 16) | (buf[base + 1] << 8) | buf[base + 2]) >>> 0;
      }
      return (((mid & 0x0f) << 24) | (buf[base + 4] << 16) | (buf[base + 5] << 8) | buf[base + 6]) >>> 0;
    }
    return buf.readUInt32BE(base + (bit ? 4 : 0));
  }

  // Precompute IPv4 start node in an IPv6 tree (walk 96 zero bits)
  let ipv4StartNode = 0;
  if (ipVersion === 6) {
    let node = 0;
    for (let i = 0; i < 96 && node < nodeCount; i += 1) {
      node = readNode(node, 0);
    }
    ipv4StartNode = node;
  }

  function lookupCountryCode(ip) {
    const s = String(ip || '').trim();
    if (!s) return '';
    let bits;
    let node = 0;
    if (s.includes(':')) {
      if (ipVersion !== 6) return '';
      bits = parseIpv6Bits(s);
    } else {
      bits = parseIpv4Bits(s);
      node = ipv4StartNode;
    }
    if (!bits) return '';

    for (let i = 0; i < bits.length; i += 1) {
      if (node >= nodeCount) break;
      node = readNode(node, bits[i]);
    }
    if (node === nodeCount || node < nodeCount) return '';

    const dataOffset = (node - nodeCount) - DATA_SEPARATOR_SIZE + dataSectionStart;
    if (dataOffset < dataSectionStart || dataOffset >= markerIdx) return '';
    const record = decodeValue(buf, dataSectionStart, dataOffset).value;
    if (!record || typeof record !== 'object') return '';
    const iso = (record.country && record.country.iso_code)
      || (record.registered_country && record.registered_country.iso_code)
      || '';
    return typeof iso === 'string' && /^[A-Za-z]{2}$/.test(iso.trim())
      ? iso.trim().toUpperCase()
      : '';
  }

  return {
    filePath,
    ipVersion,
    nodeCount,
    lookupCountryCode,
  };
}

module.exports = {
  openMmdbCountryReader,
};
