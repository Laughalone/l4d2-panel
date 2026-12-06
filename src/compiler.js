'use strict';

const fs = require('fs/promises');
const path = require('path');
const { runExec } = require('./exec');
const { assertSourceRel, isInside } = require('./safe-path');
const { PanelError } = require('./errors');

function createCompiler({ spcomp, scriptingDir, includeDirs, stagingDir, pluginsDir, execFileImpl }) {
  function assertStagingSafe() {
    const staging = path.resolve(stagingDir);
    const plugins = path.resolve(pluginsDir);
    if (isInside(plugins, staging)) {
      throw new PanelError('編譯輸出目錄不可放在 plugins 內。請修改 stagingDir。', 'STAGING', 500);
    }
  }

  async function compile(sourceRel) {
    assertStagingSafe();
    const parts = assertSourceRel(sourceRel);
    const sourceAbs = path.resolve(scriptingDir, ...parts);
    if (!isInside(scriptingDir, sourceAbs)) {
      throw new PanelError('原始檔超出 scripting 目錄。', 'PATH_ESCAPE', 400);
    }
    let sourceStat;
    try {
      sourceStat = await fs.lstat(sourceAbs);
    } catch (err) {
      if (err.code === 'ENOENT') throw new PanelError('找不到原始檔。', 'NOT_FOUND', 404);
      throw err;
    }
    if (sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
      throw new PanelError('原始檔必須是一般檔案。', 'NOT_FOUND', 400);
    }
    const outName = `${parts[parts.length - 1].replace(/\.sp$/i, '')}.smx`;
    const outAbs = path.resolve(stagingDir, outName);
    if (!isInside(stagingDir, outAbs)) throw new PanelError('編譯輸出路徑不合法。', 'PATH_ESCAPE', 500);
    await fs.mkdir(stagingDir, { recursive: true });
    const args = [sourceAbs, `-o${outAbs}`, ...includeDirs.map((dir) => `-i${dir}`)];
    let ok = true;
    let stdout = '';
    let stderr = '';
    try {
      const result = await runExec(execFileImpl, spcomp, args, {
        cwd: scriptingDir,
        timeout: 45000,
        maxBuffer: 2 * 1024 * 1024,
      });
      stdout = result.stdout;
      stderr = result.stderr;
    } catch (err) {
      ok = false;
      stdout = err.stdout || '';
      stderr = err.stderr || err.message || '';
    }
    if (!ok) await fs.rm(outAbs, { force: true });
    let staged = null;
    if (ok) {
      try {
        const st = await fs.stat(outAbs);
        if (st.isFile() && st.size > 0) staged = { name: outName, size: st.size, mtime: Math.round(st.mtimeMs) };
        else ok = false;
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
        ok = false;
      }
    }
    const output = [stdout, stderr].filter(Boolean).join('\n').slice(0, 100000);
    return { ok, name: parts.join('/'), output, staged, outName, args };
  }

  async function compileStagedSource({ sourceAbs, extraIncludeDirs = [], outDir }) {
    assertStagingSafe();
    const resolvedSource = path.resolve(sourceAbs);
    const resolvedOutDir = path.resolve(outDir || stagingDir);
    if (isInside(path.resolve(pluginsDir), resolvedOutDir)) {
      throw new PanelError('編譯輸出目錄不可放在 plugins 內。', 'STAGING', 500);
    }
    let sourceStat;
    try {
      sourceStat = await fs.lstat(resolvedSource);
    } catch (err) {
      if (err.code === 'ENOENT') throw new PanelError('找不到暫存原始檔。', 'NOT_FOUND', 404);
      throw err;
    }
    if (sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
      throw new PanelError('暫存原始檔必須是一般檔案。', 'NOT_FOUND', 400);
    }
    const baseName = path.basename(resolvedSource);
    if (!/\.sp$/i.test(baseName)) {
      throw new PanelError('只能編譯 .sp 原始檔。', 'INVALID_SOURCE', 400);
    }
    const outName = `${baseName.replace(/\.sp$/i, '')}.smx`;
    const outAbs = path.resolve(resolvedOutDir, outName);
    if (!isInside(resolvedOutDir, outAbs)) {
      throw new PanelError('編譯輸出路徑不合法。', 'PATH_ESCAPE', 500);
    }
    await fs.mkdir(resolvedOutDir, { recursive: true });
    const allIncludes = [...extraIncludeDirs, ...includeDirs].filter(Boolean);
    const args = [resolvedSource, `-o${outAbs}`, ...allIncludes.map((dir) => `-i${dir}`)];
    let ok = true;
    let stdout = '';
    let stderr = '';
    try {
      const result = await runExec(execFileImpl, spcomp, args, {
        cwd: path.dirname(resolvedSource),
        timeout: 45000,
        maxBuffer: 2 * 1024 * 1024,
      });
      stdout = result.stdout;
      stderr = result.stderr;
    } catch (err) {
      ok = false;
      stdout = err.stdout || '';
      stderr = err.stderr || err.message || '';
    }
    if (!ok) await fs.rm(outAbs, { force: true });
    let staged = null;
    if (ok) {
      try {
        const st = await fs.stat(outAbs);
        if (st.isFile() && st.size > 0) {
          staged = { name: outName, abs: outAbs, size: st.size, mtime: Math.round(st.mtimeMs) };
        } else {
          ok = false;
        }
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
        ok = false;
      }
    }
    const output = [stdout, stderr].filter(Boolean).join('\n').slice(0, 100000);
    return { ok, name: baseName, output, staged, outName, args };
  }

  return { compile, compileStagedSource, assertStagingSafe };
}

module.exports = { createCompiler };
