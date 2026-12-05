'use strict';

const { parseVersion, compareVersions } = require('./update/version');

const MAX_INPUT_BYTES = 200 * 1024;
const MAX_OUTPUT_CHARS = 20000;
const SECTION_HEADER_RE = /^##\s+v?(\d+\.\d+\.\d+)\s*(?:[-–—]\s*(.+?))?\s*$/;

function capUtf8Input(text) {
  if (typeof text !== 'string' || !text) return '';
  if (Buffer.byteLength(text, 'utf8') <= MAX_INPUT_BYTES) return text;
  const buf = Buffer.from(text, 'utf8').subarray(0, MAX_INPUT_BYTES);
  let sliced = buf.toString('utf8');
  if (sliced.endsWith('\uFFFD')) {
    sliced = sliced.replace(/\uFFFD+$/, '');
  }
  const lastNewline = sliced.lastIndexOf('\n');
  return lastNewline > 0 ? sliced.slice(0, lastNewline) : sliced;
}

function capOutput(text, maxChars = MAX_OUTPUT_CHARS) {
  if (typeof text !== 'string') return '';
  if (text.length <= maxChars) return text;
  const suffix = '\n…（內容過長，已截斷）';
  const keep = Math.max(0, maxChars - suffix.length);
  return `${text.slice(0, keep).trimEnd()}${suffix}`;
}

function parseChangelog(text) {
  const capped = capUtf8Input(text);
  if (!capped) return [];
  const lines = capped.split(/\r?\n/);
  const sections = [];
  let current = null;

  for (const line of lines) {
    const match = SECTION_HEADER_RE.exec(line);
    if (match) {
      const parsed = parseVersion(match[1]);
      if (parsed) {
        if (current) {
          current.body = capOutput(current.lines.join('\n').trim());
          delete current.lines;
          sections.push(current);
        }
        const dateRaw = match[2] ? match[2].trim() : '';
        current = {
          version: parsed.raw,
          date: dateRaw || null,
          lines: [],
        };
        continue;
      }
    }
    if (current) current.lines.push(line);
  }

  if (current) {
    current.body = capOutput(current.lines.join('\n').trim());
    delete current.lines;
    sections.push(current);
  }

  return sections;
}

function extractSection(text, version) {
  const target = parseVersion(typeof version === 'string' ? version : '');
  if (!target) return null;
  const sections = parseChangelog(text);
  const found = sections.find((sec) => sec.version === target.raw);
  if (!found || !found.body) return null;
  return capOutput(found.body);
}

function sectionsBetween(text, installedVersion, latestVersion) {
  const installed = parseVersion(typeof installedVersion === 'string' ? installedVersion : '');
  const latest = parseVersion(typeof latestVersion === 'string' ? latestVersion : '');
  if (!installed || !latest) return [];
  if (compareVersions(latest, installed) <= 0) return [];

  const sections = parseChangelog(text);
  const seen = new Set();
  const matched = [];
  for (const sec of sections) {
    if (seen.has(sec.version)) continue;
    const cmpInstalled = compareVersions(sec.version, installed);
    const cmpLatest = compareVersions(sec.version, latest);
    if (cmpInstalled != null && cmpLatest != null && cmpInstalled > 0 && cmpLatest <= 0) {
      seen.add(sec.version);
      matched.push(sec);
    }
  }
  matched.sort((a, b) => compareVersions(b.version, a.version));
  return matched;
}

function formatSections(sections, maxChars = MAX_OUTPUT_CHARS) {
  if (!Array.isArray(sections) || sections.length === 0) return '';
  const blocks = sections
    .filter((sec) => sec && typeof sec.version === 'string')
    .map((sec) => {
      const heading = sec.date ? `## ${sec.version} - ${sec.date}` : `## ${sec.version}`;
      const body = typeof sec.body === 'string' ? sec.body.trim() : '';
      return body ? `${heading}\n${body}` : heading;
    });
  return capOutput(blocks.join('\n\n'), maxChars);
}

module.exports = {
  MAX_INPUT_BYTES,
  MAX_OUTPUT_CHARS,
  parseChangelog,
  extractSection,
  sectionsBetween,
  formatSections,
};
