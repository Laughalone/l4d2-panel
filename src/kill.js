'use strict';

const path = require('path');
const { execFile } = require('child_process');
const { runExec } = require('./exec');
const { PanelError } = require('./errors');

const LIST_COMMAND = "Get-CimInstance Win32_Process -Filter \"Name = 'srcds.exe'\" | ForEach-Object { '{0}|{1}' -f $_.ProcessId, $_.ExecutablePath }";

function normalizeExe(value) {
  return path.win32.normalize(String(value || '').trim()).replace(/\\+/g, '\\').toLowerCase();
}

function pidsOnPort(netstatText, port) {
  const pids = new Set();
  const suffix = `:${port}`;
  for (const line of String(netstatText || '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) continue;
    const local = parts[1] || '';
    if (!local.toLowerCase().endsWith(suffix)) continue;
    const pid = Number(parts[parts.length - 1]);
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  return [...pids];
}

function parseProcessList(text) {
  const processes = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const splitAt = trimmed.indexOf('|');
    if (splitAt <= 0) continue;
    const pid = Number(trimmed.slice(0, splitAt));
    const exe = trimmed.slice(splitAt + 1).trim();
    if (!Number.isInteger(pid) || pid <= 0 || !exe) continue;
    processes.push({ pid, exe });
  }
  return processes;
}

function selectKillPids({ processes, portPids, srcdsPath }) {
  const wanted = normalizeExe(srcdsPath);
  const matched = (processes || []).filter((item) => Number.isInteger(item.pid) && item.pid > 0 && normalizeExe(item.exe) === wanted);
  const onPort = matched.filter((item) => (portPids || []).includes(item.pid));
  if (onPort.length >= 1) return { pids: onPort.map((item) => item.pid), code: 'PORT' };
  if (matched.length === 1) return { pids: [matched[0].pid], code: 'PATH' };
  if (matched.length === 0) return { pids: [], code: 'NOT_FOUND' };
  return { pids: [], code: 'AMBIGUOUS' };
}

function taskkillArgs(pid) {
  if (!Number.isInteger(pid) || pid < 1) throw new PanelError('PID 不合法。', 'KILL', 400);
  return ['/PID', String(pid), '/T', '/F'];
}

async function defaultListProcesses(execFileImpl) {
  if (process.platform !== 'win32') {
    throw new PanelError('強制結束只支援 Windows。', 'PLATFORM', 400);
  }
  const { stdout } = await runExec(execFileImpl || execFile, 'powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    LIST_COMMAND,
  ], { timeout: 15000, windowsHide: true });
  return parseProcessList(stdout);
}

async function defaultPortPids(execFileImpl, port) {
  if (process.platform !== 'win32') return [];
  try {
    const { stdout } = await runExec(execFileImpl || execFile, 'netstat', ['-ano'], {
      timeout: 10000,
      windowsHide: true,
    });
    return pidsOnPort(stdout, port);
  } catch {
    return [];
  }
}

async function defaultKillPid(execFileImpl, pid) {
  const args = taskkillArgs(pid);
  await runExec(execFileImpl || execFile, 'taskkill', args, { timeout: 15000, windowsHide: true });
  return args;
}

function createKiller({
  paths,
  launch,
  execFileImpl,
  listProcesses,
  listPortPids,
  killPid,
}) {
  const list = listProcesses || (() => defaultListProcesses(execFileImpl));
  const ports = listPortPids || ((port) => defaultPortPids(execFileImpl, port));
  const kill = killPid || ((pid) => defaultKillPid(execFileImpl, pid));

  async function killMatching() {
    const settings = await launch.load();
    const processes = await list();
    const portPids = await ports(settings.port);
    const selected = selectKillPids({ processes, portPids, srcdsPath: paths.srcds });
    if (!selected.pids.length) {
      const message = selected.code === 'AMBIGUOUS'
        ? '找到多個相同路徑的 srcds.exe，而且無法用連接埠分辨。為避免誤殺其他實例，已拒絕強制結束。'
        : '找不到路徑符合設定的 srcds.exe。';
      throw new PanelError(message, selected.code, selected.code === 'NOT_FOUND' ? 404 : 409);
    }
    const killed = [];
    for (const pid of selected.pids) {
      const args = await kill(pid);
      if (args && (args.includes('/IM') || args.some((arg) => /srcds\.exe/i.test(arg)))) {
        throw new PanelError('拒絕以檔名結束行程。', 'KILL', 500);
      }
      killed.push(pid);
    }
    return { pids: killed, port: settings.port, matchedBy: selected.code };
  }

  return { killMatching };
}

module.exports = {
  normalizeExe,
  pidsOnPort,
  parseProcessList,
  selectKillPids,
  taskkillArgs,
  createKiller,
  defaultListProcesses,
  defaultPortPids,
};
