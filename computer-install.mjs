// Installer for the pinned cua-driver runtime. Native-only: it downloads one
// archive from the pinned URL, verifies it byte-for-byte against the pinned
// sha256, extracts it under strict bounds and only then activates it.
//
// Layout (all under `<dataDir>/computer-use/`):
//   driver/<descriptorId>/<target>/driver/...   the extracted runtime
//   active.json                                  which install is live + its hashes
//   staging/<random>/                            work area, removed on every exit
//   .install.lock/                               one installer at a time
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { CUA_DRIVER_DESCRIPTOR } from './cua-driver-descriptor.mjs';

const MAX_REDIRECTS = 5;
const LOCK_STALE_MS = 15 * 60 * 1000;

export class ComputerInstallError extends Error {
  constructor(message, code = 'computer_install_failed', status = 500) {
    super(message);
    this.name = 'ComputerInstallError';
    this.code = code;
    this.status = status;
  }
}

function fail(message, code, status) { throw new ComputerInstallError(message, code, status); }

export function currentCuaTarget(platform = process.platform, arch = process.arch) {
  const id = `${platform}-${arch}`;
  return CUA_DRIVER_DESCRIPTOR.targets[id] ? id : null;
}

function targetFor(descriptor, targetId) {
  const target = descriptor.targets[targetId];
  if (!target) return null;
  return target;
}

function compareVersions(left, right) {
  const a = String(left).split('.').map(Number);
  const b = String(right).split('.').map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] || 0) - (b[index] || 0);
    if (diff) return diff;
  }
  return 0;
}

/** macOS release of this machine, e.g. 15.2. Returns null elsewhere/unknown. */
function macOsVersion() {
  if (process.platform !== 'darwin') return null;
  // Darwin 25 = macOS 26, Darwin 24 = 15, ... (Darwin N = macOS N-9 from 20 up).
  const major = Number(os.release().split('.')[0]);
  if (!Number.isFinite(major) || major < 20) return null;
  return `${major - 9}.0`;
}

function supportProblem(target, targetId, descriptor = CUA_DRIVER_DESCRIPTOR) {
  if (!target) return 'platform_unqualified';
  // Linux is pinned in the descriptor but not yet qualified for computer use.
  if (descriptor === CUA_DRIVER_DESCRIPTOR && targetId.startsWith('linux-')) return 'platform_unqualified';
  if (target.status !== 'active') return 'platform_unqualified';
  if (targetId.startsWith('darwin-')) {
    const version = macOsVersion();
    if (version && compareVersions(version, target.minimumOs) < 0) return 'os_too_old';
  }
  return null;
}

function root(dataDir) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) {
    fail('A canonical absolute dataDir is required.', 'invalid_data_dir', 400);
  }
  return path.join(dataDir, 'computer-use');
}

function sha256File(file) {
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!read) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}

function inside(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function run(file, args, { timeout = 15_000, env } = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, windowsHide: true, env, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout: String(stdout), stderr: String(stderr) }));
      else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

// ---- download ------------------------------------------------------------

function download(url, destination, { expectedBytes, allowedRedirectHosts, signal, onProgress, allowHttp }) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    let redirects = 0;
    const originHost = new URL(url).host;
    const abortError = () => new ComputerInstallError('The driver download was cancelled.', 'cancelled', 499);
    if (signal?.aborted) { reject(abortError()); return; }

    const get = (target) => {
      const parsed = new URL(target);
      const client = parsed.protocol === 'https:' ? https : (allowHttp && parsed.protocol === 'http:' ? http : null);
      if (!client) { reject(new ComputerInstallError('The driver download must use https.', 'download_insecure', 400)); return; }
      const request = client.get(parsed, { headers: { 'user-agent': 'cortex-miniapp-cli-sdk', accept: 'application/octet-stream' } }, (response) => {
        const status = response.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status)) {
          response.resume();
          const location = response.headers.location;
          if (!location || redirects >= MAX_REDIRECTS) { reject(new ComputerInstallError('The driver download redirected too many times.', 'download_redirect', 502)); return; }
          redirects += 1;
          const next = new URL(location, parsed);
          if (next.host !== originHost && !allowedRedirectHosts.includes(next.host) && next.host !== 'github.com') {
            reject(new ComputerInstallError('The driver download redirected to an unexpected host.', 'download_redirect', 502));
            return;
          }
          get(next.toString());
          return;
        }
        if (status !== 200) {
          response.resume();
          reject(new ComputerInstallError(`The driver download failed with HTTP ${status}.`, 'download_failed', 502));
          return;
        }
        const declared = Number(response.headers['content-length']);
        if (Number.isFinite(declared) && declared > expectedBytes) {
          response.resume();
          reject(new ComputerInstallError('The driver download is larger than pinned.', 'download_too_large', 502));
          return;
        }
        const out = fs.createWriteStream(destination, { mode: 0o600, flags: 'wx' });
        let received = 0;
        response.on('data', (chunk) => {
          received += chunk.length;
          if (received > expectedBytes) { request.destroy(new ComputerInstallError('The driver download is larger than pinned.', 'download_too_large', 502)); return; }
          hash.update(chunk);
          onProgress?.({ phase: 'download', bytes: received, total: expectedBytes });
        });
        response.on('error', reject);
        out.on('error', reject);
        out.on('finish', () => resolve({ bytes: received, sha256: hash.digest('hex') }));
        response.pipe(out);
      });
      request.setTimeout(60_000, () => request.destroy(new ComputerInstallError('The driver download timed out.', 'download_timeout', 504)));
      request.on('error', (error) => reject(error instanceof ComputerInstallError ? error : new ComputerInstallError(`The driver download failed: ${error.message}`, 'download_failed', 502)));
      signal?.addEventListener('abort', () => request.destroy(abortError()), { once: true });
    };
    get(url);
  });
}

// ---- tar.gz --------------------------------------------------------------

function parseOctal(buffer) {
  const text = buffer.toString('latin1').replace(/\0.*$/s, '').trim();
  return text ? parseInt(text, 8) : 0;
}

function parsePax(buffer) {
  const records = {};
  let offset = 0;
  while (offset < buffer.length) {
    const space = buffer.indexOf(0x20, offset);
    if (space < 0) break;
    const length = Number(buffer.subarray(offset, space).toString('latin1'));
    if (!Number.isInteger(length) || length <= 0) break;
    const record = buffer.subarray(space + 1, offset + length - 1).toString('utf8');
    const equals = record.indexOf('=');
    if (equals > 0) records[record.slice(0, equals)] = record.slice(equals + 1);
    offset += length;
  }
  return records;
}

function safeRelative(name, strip) {
  const parts = name.split('/').filter((part) => part && part !== '.');
  if (parts.some((part) => part === '..') || path.isAbsolute(name) || /^[a-zA-Z]:/.test(name) || name.includes('\0') || name.includes('\\')) {
    fail('The driver archive contains an unsafe path.', 'archive_unsafe', 502);
  }
  return parts.slice(strip).join('/');
}

/** Streaming ustar/pax reader on top of node:zlib. Regular files and directories only. */
export async function extractTarGz(archive, destination, { stripComponents = 0, maxEntries, maxUncompressedBytes }) {
  const source = fs.createReadStream(archive).pipe(zlib.createGunzip());
  let pending = Buffer.alloc(0);
  let entries = 0;
  let total = 0;
  let longName = null;
  let paxNext = {};
  let paxGlobal = {};
  let current = null; // { fd, remaining, padding, skip }
  const created = [];

  const closeCurrent = () => { if (current?.fd !== undefined) fs.closeSync(current.fd); };
  try {
    for await (const chunk of source) {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      for (;;) {
        if (current) {
          if (current.remaining > 0) {
            if (!pending.length) break;
            const take = Math.min(current.remaining, pending.length);
            const slice = pending.subarray(0, take);
            if (current.kind === 'file') fs.writeSync(current.fd, slice);
            else if (current.kind === 'meta') current.chunks.push(Buffer.from(slice));
            current.remaining -= take;
            pending = pending.subarray(take);
            if (current.remaining > 0) break;
          }
          if (current.padding > 0) {
            if (pending.length < current.padding) break;
            pending = pending.subarray(current.padding);
            current.padding = 0;
          }
          if (current.kind === 'file') {
            fs.closeSync(current.fd);
            if (current.mode & 0o111) fs.chmodSync(current.target, 0o755); else fs.chmodSync(current.target, 0o644);
          } else if (current.kind === 'meta') {
            const data = Buffer.concat(current.chunks);
            if (current.type === 'L') longName = data.toString('utf8').replace(/\0.*$/s, '');
            else if (current.type === 'x') paxNext = parsePax(data);
            else if (current.type === 'g') paxGlobal = { ...paxGlobal, ...parsePax(data) };
          }
          current = null;
        }
        if (pending.length < 512) break;
        const header = pending.subarray(0, 512);
        pending = pending.subarray(512);
        if (header.every((byte) => byte === 0)) continue;
        const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
        const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/s, '');
        const size = parseOctal(header.subarray(124, 136));
        const mode = parseOctal(header.subarray(100, 108));
        const type = String.fromCharCode(header[156] || 0x30);
        const padding = (512 - (size % 512)) % 512;
        if (type === 'x' || type === 'g' || type === 'L') {
          if (size > 1024 * 1024) fail('The driver archive metadata is too large.', 'archive_unsafe', 502);
          current = { kind: 'meta', type, remaining: size, padding, chunks: [] };
          continue;
        }
        const name = paxNext.path || paxGlobal.path || longName || (prefix ? `${prefix}/${rawName}` : rawName);
        paxNext = {};
        longName = null;
        entries += 1;
        if (entries > maxEntries) fail('The driver archive has too many entries.', 'archive_limit', 502);
        if (type === '1' || type === '2') fail('The driver archive contains a link.', 'archive_unsafe', 502);
        if (type !== '0' && type !== '5' && type !== '\0') fail('The driver archive contains an unsupported entry type.', 'archive_unsafe', 502);
        const relative = safeRelative(name, stripComponents);
        if (!relative) { current = { kind: 'skip', remaining: size, padding }; continue; }
        const target = path.join(destination, relative);
        if (!inside(destination, target)) fail('The driver archive contains an unsafe path.', 'archive_unsafe', 502);
        if (type === '5') { fs.mkdirSync(target, { recursive: true, mode: 0o755 }); continue; }
        total += size;
        if (total > maxUncompressedBytes) fail('The driver archive is larger than allowed.', 'archive_limit', 502);
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
        const fd = fs.openSync(target, 'wx', 0o600);
        created.push(target);
        current = { kind: 'file', fd, target, mode, remaining: size, padding };
      }
    }
    if (current) fail('The driver archive ended unexpectedly.', 'archive_unsafe', 502);
  } catch (error) {
    closeCurrent();
    throw error;
  }
  return { entries, bytes: total };
}

// ---- zip -----------------------------------------------------------------

/** Central-directory zip reader (deflate or stored). Whole archive in memory: pinned archives are small. */
export function extractZip(archive, destination, { stripComponents = 0, maxEntries, maxUncompressedBytes }) {
  const data = fs.readFileSync(archive);
  let eocd = -1;
  for (let offset = data.length - 22; offset >= Math.max(0, data.length - 65_557); offset -= 1) {
    if (data.readUInt32LE(offset) === 0x06054b50) { eocd = offset; break; }
  }
  if (eocd < 0) fail('The driver archive is not a zip file.', 'archive_unsafe', 502);
  const count = data.readUInt16LE(eocd + 10);
  let cursor = data.readUInt32LE(eocd + 16);
  if (count > maxEntries) fail('The driver archive has too many entries.', 'archive_limit', 502);
  let total = 0;
  for (let index = 0; index < count; index += 1) {
    if (data.readUInt32LE(cursor) !== 0x02014b50) fail('The driver archive is malformed.', 'archive_unsafe', 502);
    const flags = data.readUInt16LE(cursor + 8);
    const method = data.readUInt16LE(cursor + 10);
    const compressedSize = data.readUInt32LE(cursor + 20);
    const size = data.readUInt32LE(cursor + 24);
    const nameLength = data.readUInt16LE(cursor + 28);
    const extraLength = data.readUInt16LE(cursor + 30);
    const commentLength = data.readUInt16LE(cursor + 32);
    const attributes = data.readUInt32LE(cursor + 38);
    const localOffset = data.readUInt32LE(cursor + 42);
    const name = data.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    cursor += 46 + nameLength + extraLength + commentLength;
    if (flags & 1) fail('The driver archive is encrypted.', 'archive_unsafe', 502);
    if (((attributes >>> 16) & 0o170000) === 0o120000) fail('The driver archive contains a link.', 'archive_unsafe', 502);
    const relative = safeRelative(name, stripComponents);
    if (!relative) continue;
    const target = path.join(destination, relative);
    if (!inside(destination, target)) fail('The driver archive contains an unsafe path.', 'archive_unsafe', 502);
    if (name.endsWith('/')) { fs.mkdirSync(target, { recursive: true }); continue; }
    total += size;
    if (total > maxUncompressedBytes) fail('The driver archive is larger than allowed.', 'archive_limit', 502);
    if (data.readUInt32LE(localOffset) !== 0x04034b50) fail('The driver archive is malformed.', 'archive_unsafe', 502);
    const start = localOffset + 30 + data.readUInt16LE(localOffset + 26) + data.readUInt16LE(localOffset + 28);
    const body = data.subarray(start, start + compressedSize);
    let output;
    if (method === 0) output = Buffer.from(body);
    else if (method === 8) output = zlib.inflateRawSync(body, { maxOutputLength: maxUncompressedBytes });
    else fail('The driver archive uses an unsupported compression method.', 'archive_unsafe', 502);
    if (output.length !== size) fail('The driver archive entry has the wrong size.', 'archive_unsafe', 502);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, output, { mode: 0o755, flag: 'wx' });
  }
  return { entries: count, bytes: total };
}

// ---- state ---------------------------------------------------------------

function activePath(dataDir) { return path.join(root(dataDir), 'active.json'); }

function readActive(dataDir) {
  try { return JSON.parse(fs.readFileSync(activePath(dataDir), 'utf8')); }
  catch { return null; }
}

function installFromActive(dataDir, active, descriptor) {
  if (!active || typeof active !== 'object') return null;
  const target = targetFor(descriptor, active.target);
  if (!target || active.descriptorId !== descriptor.descriptorId || active.target !== currentCuaTarget()) return null;
  const base = path.join(root(dataDir), 'driver', active.descriptorId, active.target);
  let real;
  try { real = fs.realpathSync(base); } catch { return null; }
  if (!inside(fs.realpathSync(root(dataDir)), real)) return null;
  for (const expected of target.expectedInstalledPaths) {
    const stat = fs.lstatSync(path.join(real, expected), { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) return null;
  }
  const executable = path.join(real, target.launchExecutable);
  const stat = fs.lstatSync(executable, { throwIfNoEntry: false });
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) return null;
  return Object.freeze({
    descriptorId: active.descriptorId,
    target: active.target,
    root: real,
    executable,
    version: descriptor.productVersion,
    sha256: String(active.executableSha256 || ''),
  });
}

/** Re-hash the launched binary against what was recorded at install time. */
export function verifyInstalledExecutable(install) {
  if (!install?.executable || !install.sha256) return false;
  try { return sha256File(install.executable) === install.sha256; }
  catch { return false; }
}

export async function cuaDriverStatus({ dataDir, descriptor = CUA_DRIVER_DESCRIPTOR } = {}) {
  const targetId = currentCuaTarget();
  const target = targetId ? targetFor(descriptor, targetId) : null;
  const problem = supportProblem(target, targetId || '', descriptor);
  const base = {
    supported: !problem,
    ...(problem ? { reason: problem } : {}),
    installed: false,
    update: false,
    estimatedDownloadBytes: target?.estimatedDownloadBytes || 0,
  };
  if (problem) return base;
  const active = readActive(dataDir);
  const install = installFromActive(dataDir, active, descriptor);
  if (install) return { ...base, installed: true, install };
  return { ...base, update: !!active };
}

// ---- macOS verification --------------------------------------------------

async function verifyMacOsIdentity(directory, target) {
  const host = target.driverHost;
  if (!host) return;
  const bundle = path.join(directory, 'driver', 'CuaDriver.app');
  const binary = path.join(directory, target.launchExecutable);
  for (const subject of [bundle, binary]) {
    try { await run('/usr/bin/codesign', ['--verify', '--strict', subject]); }
    catch { fail('The driver signature is not valid.', 'signature_invalid', 502); }
  }
  const details = await run('/usr/bin/codesign', ['-dv', bundle]).catch((error) => error);
  const text = `${details.stdout || ''}\n${details.stderr || ''}`;
  if (!text.includes(`Identifier=${host.bundleIdentifier}`) || !text.includes(`TeamIdentifier=${host.teamIdentifier}`)) {
    fail('The driver is not signed by the expected publisher.', 'signature_identity', 502);
  }
  const binaryDetails = await run('/usr/bin/codesign', ['-dv', binary]).catch((error) => error);
  if (!`${binaryDetails.stdout || ''}\n${binaryDetails.stderr || ''}`.includes(`TeamIdentifier=${host.teamIdentifier}`)) {
    fail('The driver binary is not signed by the expected publisher.', 'signature_identity', 502);
  }
}

// ---- install -------------------------------------------------------------

function acquireLock(base) {
  const lock = path.join(base, '.install.lock');
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
      fs.writeFileSync(path.join(lock, 'pid'), String(process.pid));
      return () => fs.rmSync(lock, { recursive: true, force: true });
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let stale = false;
      try {
        const age = Date.now() - fs.statSync(lock).mtimeMs;
        const pid = Number(fs.readFileSync(path.join(lock, 'pid'), 'utf8'));
        let alive = false;
        try { process.kill(pid, 0); alive = true; } catch (killError) { alive = killError?.code === 'EPERM'; }
        stale = age > LOCK_STALE_MS || !alive;
      } catch { stale = true; }
      if (!stale) fail('Another driver installation is already running.', 'install_busy', 409);
      fs.rmSync(lock, { recursive: true, force: true });
    }
  }
  fail('The driver installation lock could not be acquired.', 'install_busy', 409);
  return null;
}

export async function ensureCuaDriver({ dataDir, signal, onProgress, descriptor = CUA_DRIVER_DESCRIPTOR, allowHttp = false } = {}) {
  const base = root(dataDir);
  const targetId = currentCuaTarget();
  const target = targetId ? targetFor(descriptor, targetId) : null;
  const problem = supportProblem(target, targetId || '', descriptor);
  if (problem) fail(`Computer control is not available on this system (${problem}).`, problem, 409);

  const existing = installFromActive(dataDir, readActive(dataDir), descriptor);
  if (existing && verifyInstalledExecutable(existing)) return existing;

  const release = acquireLock(base);
  const staging = path.join(base, 'staging', randomBytes(8).toString('hex'));
  try {
    fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
    const archivePath = path.join(staging, 'driver.archive');
    const { artifact } = target;
    const downloaded = await download(artifact.url, archivePath, {
      expectedBytes: artifact.bytes, allowedRedirectHosts: artifact.allowedRedirectHosts, signal, onProgress, allowHttp,
    });
    onProgress?.({ phase: 'verify' });
    if (downloaded.bytes !== artifact.bytes || downloaded.sha256 !== artifact.sha256) {
      fail('The downloaded driver does not match the pinned hash.', 'hash_mismatch', 502);
    }
    onProgress?.({ phase: 'extract' });
    const extracted = path.join(staging, 'extracted');
    fs.mkdirSync(path.join(extracted, 'driver'), { recursive: true, mode: 0o755 });
    const policy = {
      stripComponents: artifact.archivePolicy.stripComponents,
      maxEntries: artifact.archivePolicy.maxEntries,
      maxUncompressedBytes: artifact.archivePolicy.maxUncompressedBytes,
    };
    const payload = path.join(extracted, 'driver');
    if (artifact.archiveFormat === 'zip') extractZip(archivePath, payload, policy);
    else await extractTarGz(archivePath, payload, policy);
    for (const expected of target.expectedInstalledPaths) {
      const stat = fs.lstatSync(path.join(extracted, expected), { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink()) fail('The driver archive is missing an expected file.', 'archive_incomplete', 502);
    }
    if (process.platform === 'darwin') {
      onProgress?.({ phase: 'sign-check' });
      await verifyMacOsIdentity(extracted, target);
      await run('/usr/bin/xattr', ['-rd', 'com.apple.quarantine', extracted]).catch(() => {});
    }
    onProgress?.({ phase: 'probe' });
    const probeExecutable = path.join(extracted, target.probe.relativeExecutable);
    fs.chmodSync(probeExecutable, 0o755);
    fs.chmodSync(path.join(extracted, target.launchExecutable), 0o755);
    const probe = await run(probeExecutable, target.probe.args, { timeout: target.probe.timeoutMs, env: { PATH: process.env.PATH || '', HOME: os.homedir() } }).catch(() => null);
    if (!probe || !probe.stdout.includes(descriptor.productVersion)) fail('The installed driver failed its version probe.', 'probe_failed', 502);

    onProgress?.({ phase: 'activate' });
    const finalDirectory = path.join(base, 'driver', descriptor.descriptorId, targetId);
    fs.rmSync(finalDirectory, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(finalDirectory), { recursive: true, mode: 0o700 });
    fs.renameSync(extracted, finalDirectory);
    const executableSha256 = sha256File(path.join(finalDirectory, target.launchExecutable));
    const temporary = `${activePath(dataDir)}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({
      descriptorId: descriptor.descriptorId, target: targetId, executableSha256, installedAt: new Date().toISOString(),
    }), { mode: 0o600 });
    fs.renameSync(temporary, activePath(dataDir));
    const install = installFromActive(dataDir, readActive(dataDir), descriptor);
    if (!install) fail('The installed driver could not be activated.', 'activate_failed', 500);
    return install;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
    release?.();
  }
}

export async function removeCuaDriver({ dataDir } = {}) {
  const base = root(dataDir);
  fs.rmSync(path.join(base, 'driver'), { recursive: true, force: true });
  fs.rmSync(activePath(dataDir), { force: true });
}
