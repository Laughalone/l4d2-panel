'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { isInside } = require('./safe-path');

const MAX_FASTDL_PATH_LENGTH = 1024;
const CONTROL_OR_BAD_RE = /[\u0000-\u001f\u007f\\:]/;
const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\s*\..*)?$/i;
const SINGLE_RANGE_RE = /^(\d*)-(\d*)$/;

const ALLOWED_INNER_EXTS = new Set([
  '.mp3',
  '.wav',
  '.ogg',
  '.vpk',
  '.bsp',
  '.nav',
  '.ain',
  '.txt',
  '.nut',
  '.mdl',
  '.vtx',
  '.vvd',
  '.phy',
  '.vtf',
  '.vmt',
  '.pcf',
]);

function isValidSegment(seg, { isDecoded }) {
  if (typeof seg !== 'string' || seg.length === 0) return false;
  if (seg === '.' || seg === '..') return false;
  if (seg.startsWith('.')) return false;
  if (seg.endsWith('.') || seg.endsWith(' ')) return false;
  if (CONTROL_OR_BAD_RE.test(seg)) return false;
  if (isDecoded && (seg.includes('/') || seg.includes('%'))) return false;
  if (WIN_RESERVED_RE.test(seg)) return false;
  return true;
}

function parseFastDlRelPath(originalUrl) {
  const rawUrl = typeof originalUrl === 'string' ? originalUrl : '';
  const qIdx = rawUrl.indexOf('?');
  const rawPath = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);

  if (rawPath !== '/fastdl' && !rawPath.startsWith('/fastdl/')) {
    return { matched: false, segments: null };
  }
  if (rawPath === '/fastdl' || rawPath === '/fastdl/') {
    return { matched: true, segments: null };
  }

  const rawRel = rawPath.slice('/fastdl/'.length);
  if (rawRel.length === 0 || rawRel.length > MAX_FASTDL_PATH_LENGTH) {
    return { matched: true, segments: null };
  }
  if (CONTROL_OR_BAD_RE.test(rawRel)) {
    return { matched: true, segments: null };
  }

  const rawSegments = rawRel.split('/');
  const decodedSegments = [];
  for (const rawSeg of rawSegments) {
    if (!isValidSegment(rawSeg, { isDecoded: false })) {
      return { matched: true, segments: null };
    }
    let decoded;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      return { matched: true, segments: null };
    }
    if (!isValidSegment(decoded, { isDecoded: true })) {
      return { matched: true, segments: null };
    }
    decodedSegments.push(decoded);
  }

  return { matched: true, segments: decodedSegments };
}

function resolveFastDlContentType(filename) {
  const lower = String(filename || '').toLowerCase();
  const isBz2 = lower.endsWith('.bz2');
  const base = isBz2 ? lower.slice(0, -4) : lower;
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return null;
  const innerExt = base.slice(dot);
  if (!ALLOWED_INNER_EXTS.has(innerExt)) return null;
  if (isBz2) return 'application/x-bzip2';
  if (innerExt === '.mp3') return 'audio/mpeg';
  if (innerExt === '.wav') return 'audio/wav';
  if (innerExt === '.ogg') return 'audio/ogg';
  return 'application/octet-stream';
}

function parseSingleRangeSpec(spec, size) {
  const match = SINGLE_RANGE_RE.exec(spec);
  if (!match) return { ok: false };
  const [, startStr, endStr] = match;
  if (startStr === '' && endStr === '') return { ok: false };

  if (startStr === '') {
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || size === 0) {
      return { ok: false };
    }
    return { ok: true, start: Math.max(0, size - suffix), end: size - 1 };
  }

  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0) {
    return { ok: false };
  }

  if (endStr === '') {
    if (start >= size) return { ok: false };
    return { ok: true, start, end: size - 1 };
  }

  const rawEnd = Number(endStr);
  if (!Number.isSafeInteger(rawEnd) || rawEnd < start || start >= size) {
    return { ok: false };
  }
  return { ok: true, start, end: Math.min(rawEnd, size - 1) };
}

function parseByteRange(rangeHeader, size) {
  if (rangeHeader == null || rangeHeader === '') {
    return { type: 'none' };
  }
  if (typeof rangeHeader !== 'string') {
    return { type: 'invalid' };
  }
  const trimmed = rangeHeader.trim();
  if (!/^bytes=/i.test(trimmed)) {
    return { type: 'invalid' };
  }
  const specList = trimmed.slice(6).trim();
  if (!specList) {
    return { type: 'invalid' };
  }
  const parts = specList.split(',').map((part) => part.trim());
  if (parts.length > 1) {
    for (const part of parts) {
      const match = SINGLE_RANGE_RE.exec(part);
      if (!match || (match[1] === '' && match[2] === '')) {
        return { type: 'invalid' };
      }
    }
    return { type: 'ignore' };
  }
  const parsed = parseSingleRangeSpec(parts[0], size);
  if (!parsed.ok) {
    return { type: 'invalid' };
  }
  return { type: 'range', start: parsed.start, end: parsed.end };
}

function sendPlainError(res, status, message, extraHeaders) {
  if (res.headersSent) return;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      res.setHeader(key, value);
    }
  }
  res.status(status).send(`${message}\n`);
}

function createFastDlMiddleware(ctx) {
  const dataDir = ctx && ctx.paths && typeof ctx.paths.dataDir === 'string' && ctx.paths.dataDir.trim()
    ? ctx.paths.dataDir
    : null;
  const fastdlRoot = dataDir ? path.join(dataDir, 'fastdl') : null;

  return function fastDlMiddleware(req, res, next) {
    const parsedPath = parseFastDlRelPath(req.originalUrl);
    if (!parsedPath.matched) {
      next();
      return;
    }

    if (!fastdlRoot) {
      sendPlainError(res, 404, 'Not Found');
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendPlainError(res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD', Connection: 'close' });
      return;
    }

    if (!parsedPath.segments || parsedPath.segments.length === 0) {
      sendPlainError(res, 404, 'Not Found');
      return;
    }

    const requestFilename = parsedPath.segments[parsedPath.segments.length - 1];
    const contentType = resolveFastDlContentType(requestFilename);
    if (!contentType) {
      sendPlainError(res, 404, 'Not Found');
      return;
    }

    (async () => {
      let rootReal;
      try {
        rootReal = await fsp.realpath(fastdlRoot);
      } catch {
        sendPlainError(res, 404, 'Not Found');
        return;
      }

      const candidate = path.resolve(rootReal, ...parsedPath.segments);
      if (!isInside(rootReal, candidate) || candidate === rootReal) {
        sendPlainError(res, 404, 'Not Found');
        return;
      }

      let targetReal;
      try {
        targetReal = await fsp.realpath(candidate);
      } catch {
        sendPlainError(res, 404, 'Not Found');
        return;
      }

      if (!isInside(rootReal, targetReal) || targetReal === rootReal) {
        sendPlainError(res, 404, 'Not Found');
        return;
      }

      if (!resolveFastDlContentType(path.basename(targetReal))) {
        sendPlainError(res, 404, 'Not Found');
        return;
      }

      let st;
      try {
        st = await fsp.stat(targetReal);
      } catch {
        sendPlainError(res, 404, 'Not Found');
        return;
      }

      if (!st.isFile()) {
        sendPlainError(res, 404, 'Not Found');
        return;
      }

      const size = st.size;
      const rangeResult = parseByteRange(req.headers.range, size);
      if (rangeResult.type === 'invalid') {
        sendPlainError(res, 416, 'Range Not Satisfiable', {
          'Content-Range': `bytes */${size}`,
        });
        return;
      }

      const isPartial = rangeResult.type === 'range';
      const statusCode = isPartial ? 206 : 200;
      const contentLength = isPartial ? (rangeResult.end - rangeResult.start + 1) : size;
      const lastModified = st.mtime.toUTCString();

      const applySuccessHeaders = () => {
        res.setHeader('Content-Type', contentType);
        res.setHeader('Content-Length', String(contentLength));
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Last-Modified', lastModified);
        res.setHeader('Cache-Control', 'public, max-age=3600');
        if (isPartial) {
          res.setHeader('Content-Range', `bytes ${rangeResult.start}-${rangeResult.end}/${size}`);
        }
      };

      if (req.method === 'HEAD' || contentLength === 0) {
        applySuccessHeaders();
        res.status(statusCode).end();
        return;
      }

      const streamOpts = isPartial
        ? { start: rangeResult.start, end: rangeResult.end }
        : undefined;
      const stream = fs.createReadStream(targetReal, streamOpts);
      const cleanup = () => {
        if (!stream.destroyed) stream.destroy();
      };

      res.on('close', cleanup);
      req.on('aborted', cleanup);

      stream.once('error', () => {
        cleanup();
        if (!res.headersSent) {
          sendPlainError(res, 404, 'Not Found');
        } else if (!res.writableEnded) {
          res.destroy();
        }
      });

      stream.once('open', () => {
        if (res.destroyed || res.writableEnded) {
          cleanup();
          return;
        }
        applySuccessHeaders();
        res.status(statusCode);
        stream.pipe(res);
      });
    })().catch(() => {
      if (!res.headersSent) {
        sendPlainError(res, 404, 'Not Found');
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });
  };
}

module.exports = {
  ALLOWED_INNER_EXTS,
  parseFastDlRelPath,
  resolveFastDlContentType,
  parseByteRange,
  createFastDlMiddleware,
};
