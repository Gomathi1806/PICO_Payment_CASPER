#!/usr/bin/env node
// Copies the canonical agent sources into this package's src/.
//
// agent/ stays the single source of truth — six other scripts import
// casper-client.js from there, so this package must not fork it. Run
// `npm run sync` in this directory after touching either file, and the
// banner below keeps anyone from editing the copy by mistake.

const fs = require('fs');
const path = require('path');

const FILES = ['casper-client.js', 'mcp-server.js'];
const from = path.join(__dirname, '..', 'agent');
const to = path.join(__dirname, 'src');

const banner = (name) =>
  `// ─── GENERATED FILE — DO NOT EDIT ───────────────────────────\n` +
  `// Copied from agent/${name} by mcp/sync.js.\n` +
  `// Edit agent/${name} and run \`npm run sync\` in mcp/ instead.\n` +
  `// ────────────────────────────────────────────────────────────\n`;

fs.mkdirSync(to, { recursive: true });

let changed = 0;
for (const name of FILES) {
  const src = fs.readFileSync(path.join(from, name), 'utf8');
  // Drop the shebang: these are required as modules, never executed
  // directly — bin/cli.js is the only entry point.
  const body = src.replace(/^#!.*\n/, '');
  const next = banner(name) + body;
  const dest = path.join(to, name);
  const prev = fs.existsSync(dest) ? fs.readFileSync(dest, 'utf8') : null;
  if (prev !== next) {
    fs.writeFileSync(dest, next);
    changed += 1;
    console.log(`synced  ${name}`);
  } else {
    console.log(`current ${name}`);
  }
}
console.log(changed ? `\n${changed} file(s) updated.` : '\nAlready up to date.');
