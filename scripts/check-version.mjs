#!/usr/bin/env node
// Every place that states the SDK version must agree, and a release tag must
// equal it. Usage: node scripts/check-version.mjs [vX.Y.Z]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const { version } = JSON.parse(read('package.json'));
assert.match(version, /^\d+\.\d+\.\d+$/, `package.json version "${version}" is not X.Y.Z`);

const docs = read('docs.html');
const contract = JSON.parse(docs.match(/<script id="miniapp-cli-sdk-contract" type="application\/json">([\s\S]*?)<\/script>/)?.[1] ?? 'null');
assert.equal(contract?.version, version, 'docs.html contract version');
const mentions = docs.match(/v\d+\.\d+\.\d+/g) ?? [];
assert(mentions.length >= 3, 'docs.html should state the version in meta, badge and footer');
for (const mention of mentions) assert.equal(mention, `v${version}`, `docs.html mentions ${mention}, expected v${version}`);
assert.match(read('README.md'), new RegExp(`Version \\*\\*${version.replaceAll('.', '\\.')}\\*\\*`), 'README version');
assert.match(read('CHANGELOG.md'), new RegExp(`^## \\[?${version.replaceAll('.', '\\.')}\\]?`, 'm'), `CHANGELOG.md has no entry for ${version}`);

const tag = process.argv[2];
if (tag) assert.equal(tag, `v${version}`, `tag ${tag} does not match package.json version ${version}`);
console.log(`version ${version} is consistent${tag ? ` with ${tag}` : ''}`);
