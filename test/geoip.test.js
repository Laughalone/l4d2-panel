'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  extractIpFromAdr,
  isPrivateOrLoopbackIp,
  getCountryNameZh,
  createGeoIpService,
} = require('../src/geoip');

test('extractIpFromAdr and isPrivateOrLoopbackIp handle IPv4, IPv6, loopback, and private ranges', () => {
  assert.equal(extractIpFromAdr('114.32.10.5:27005'), '114.32.10.5');
  assert.equal(extractIpFromAdr('[2001:db8::1]:27005'), '2001:db8::1');
  assert.equal(extractIpFromAdr('loopback'), '127.0.0.1');
  assert.equal(extractIpFromAdr(''), '');

  assert.equal(isPrivateOrLoopbackIp('127.0.0.1'), true);
  assert.equal(isPrivateOrLoopbackIp('192.168.1.50'), true);
  assert.equal(isPrivateOrLoopbackIp('10.0.0.2'), true);
  assert.equal(isPrivateOrLoopbackIp('172.16.5.1'), true);
  assert.equal(isPrivateOrLoopbackIp('::1'), true);
  assert.equal(isPrivateOrLoopbackIp('114.32.10.5'), false);
  assert.equal(isPrivateOrLoopbackIp('8.8.8.8'), false);
});

test('getCountryNameZh returns concise Traditional Chinese names', () => {
  assert.equal(getCountryNameZh('TW'), '台灣');
  assert.equal(getCountryNameZh('JP'), '日本');
  assert.equal(getCountryNameZh('HK'), '香港');
  assert.equal(getCountryNameZh('MO'), '澳門');
  assert.equal(getCountryNameZh('US'), '美國');
  assert.equal(getCountryNameZh('LAN'), '本地區網');
});

test('createGeoIpService resolves public IPs with caching, fallback, private IP shortcut, and SVG flags', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.startsWith('https://api.country.is/114.32.10.5')) {
      return { ok: true, json: async () => ({ country: 'TW', ip: '114.32.10.5' }) };
    }
    if (url.startsWith('https://api.country.is/203.0.113.9')) {
      return { ok: false };
    }
    if (url.startsWith('http://ip-api.com/json/203.0.113.9')) {
      return { ok: true, json: async () => ({ status: 'success', countryCode: 'JP' }) };
    }
    if (url === 'https://flagcdn.com/tw.svg') {
      return { ok: true, text: async () => '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 3"></svg>' };
    }
    return { ok: false };
  };

  const geo = createGeoIpService({ fetchImpl });

  // Private IP makes zero network calls
  assert.deepEqual(await geo.lookupAdr('192.168.1.8:27005'), { countryCode: 'LAN', countryName: '本地區網' });
  assert.equal(calls.length, 0);

  // Public IP lookup + cache hit
  const map = await geo.enrichPlayers([
    { uniqueid: 'STEAM_1:0:1', adr: '114.32.10.5:27005' },
    { uniqueid: 'STEAM_1:0:2', adr: '203.0.113.9:27005' },
    { uniqueid: 'BOT', adr: '' },
  ]);
  assert.deepEqual(map.get('114.32.10.5:27005'), { countryCode: 'TW', countryName: '台灣' });
  assert.deepEqual(map.get('203.0.113.9:27005'), { countryCode: 'JP', countryName: '日本' });
  assert.equal(calls.length, 3); // primary TW + failed primary JP + fallback JP

  // Second lookup hits cache with zero extra calls
  assert.deepEqual(await geo.lookupAdr('114.32.10.5:27005'), { countryCode: 'TW', countryName: '台灣' });
  assert.equal(calls.length, 3);

  // Flag SVG validation & caching
  assert.equal(await geo.getFlagSvg('../etc'), null);
  assert.equal(await geo.getFlagSvg('LAN'), null);
  const svg1 = await geo.getFlagSvg('tw');
  const svg2 = await geo.getFlagSvg('TW');
  assert.ok(Buffer.isBuffer(svg1));
  assert.match(svg1.toString('utf8'), /<svg/);
  assert.equal(svg1, svg2);
  assert.equal(calls.length, 4);
});
