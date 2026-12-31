#!/usr/bin/env node
// Copies the sign-in code into an app that ships without node_modules:
//   node scripts/vendor-auth.mjs <app>/vendor/miniapp-cli-sdk [--allow-dirty]
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const source = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = process.argv.slice(2).find((arg) => !arg.startsWith('--'));
// The folder is replaced, so it must be one that is meant for this copy.
if (!target || path.basename(path.resolve(target)) !== 'miniapp-cli-sdk') {
  console.error('Usage: node scripts/vendor-auth.mjs <app>/vendor/miniapp-cli-sdk [--allow-dirty]');
  process.exit(1);
}
// Only what `auth.mjs` imports.
const NAMES = ['LICENSE', 'auth.d.ts', 'auth.mjs', 'cli-env.mjs', 'provider-adapters.mjs'];

const git = (...args) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' }).trim();
const dirty = Boolean(git('status', '--porcelain'));
if (dirty && !process.argv.includes('--allow-dirty')) {
  console.error('The SDK has uncommitted changes. Commit them, or pass --allow-dirty for a local test.');
  process.exit(1);
}

fs.rmSync(target, { recursive: true, force: true });
fs.mkdirSync(target, { recursive: true });
const files = {};
for (const name of NAMES) {
  const body = fs.readFileSync(path.join(source, name));
  fs.writeFileSync(path.join(target, name), body);
  files[name] = crypto.createHash('sha256').update(body).digest('hex');
}
const { version } = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
fs.writeFileSync(path.join(target, 'VENDOR.json'),
  `${JSON.stringify({ version, commit: git('rev-parse', 'HEAD'), dirty, files }, null, 2)}\n`);
console.log(`Copied SDK ${version} to ${target}${dirty ? ' (uncommitted source)' : ''}.`);
