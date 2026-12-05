#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { extractSection } = require('../src/changelog');

const version = process.argv[2] || '';
const changelogPath = process.argv[3] || path.join(__dirname, '..', 'CHANGELOG.md');

if (!version) process.exit(0);

let text = '';
try {
  text = fs.readFileSync(changelogPath, 'utf8');
} catch {
  process.exit(0);
}

const body = extractSection(text, version);
if (body) {
  process.stdout.write(`${body}\n`);
}
