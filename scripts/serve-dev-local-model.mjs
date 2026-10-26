#!/usr/bin/env node
// Optional observed mode: --run-dir DIR [--resume], inside the owner's named psmux session.
// STOP or SIGINT closes admission and drains responses for at most 30s. Graceful exit=75;
// forced unfinished-range closure or failure=1. Remove STOP explicitly before --resume.
// Startup re-hashes files on every attempt. Only the CLIENT's SHA-verified cache chunks
// are download resume units; HTTP finish is not proof of a client cache commit.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, openSync, closeSync, readFileSync, writeFileSync,
  readSync, fstatSync, fsyncSync, renameSync, unlinkSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const usage = 'Usage: serve-dev-local-model.mjs --bundle DIRECTORY [--port 8798] [--sample-dir AUTHORIZED_SAMPLE_DIRECTORY] [--run-dir DIRECTORY [--resume]]';
const args = process.argv.slice(2), options = {};
for (let index = 0; index < args.length; index++) {
  const key = args[index];
  if (Object.hasOwn(options, key)) throw new Error(usage);
  if (key === '--resume') { options[key] = true; continue; }
  if (!['--bundle', '--port', '--sample-dir', '--run-dir'].includes(key) || !args[index + 1] || args[index + 1].startsWith('--')) throw new Error(usage);
  options[key] = args[++index];
}
if (!options['--bundle'] || options['--resume'] && !options['--run-dir']) throw new Error(usage);
const port = Number(options['--port'] ?? 8798);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--port must be 1..65535');
const runDirectory = options['--run-dir'] ? path.resolve(options['--run-dir']) : null;
const sessionName = process.env.PSMUX_SESSION_NAME;
if (runDirectory && (!sessionName || !/^[A-Za-z0-9_.-]+$/.test(sessionName))) throw new Error('Observed supplier requires a uniquely named psmux owner and PSMUX_SESSION_NAME. Launch it through the psmux launcher.');
const schema = 'babel-local-model-supplier-run-v1', started = Date.now();
const attemptId = `${new Date(started).toISOString().replace(/[:.]/g, '-')}-${process.pid}-${randomUUID().slice(0, 8)}`;
const hash = value => createHash('sha256').update(value).digest('hex');
const canonical = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const readJson = filename => JSON.parse(readFileSync(filename, 'utf8'));
const pause = new Int32Array(new SharedArrayBuffer(4));
let atomicSequence = 0;
function atomic(filename, value) {
  const temporary = `${filename}.tmp-${attemptId}-${++atomicSequence}`;
  writeFileSync(temporary, JSON.stringify(value, null, 2));
  const descriptor = openSync(temporary, 'r+');
  try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
  for (let attempt = 0; ; attempt++) {
    try { renameSync(temporary, filename); break; }
    catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 10) throw error;
      Atomics.wait(pause, 0, 0, 20);
    }
  }
}
const counterNames = ['attempts', 'verificationBytesRead', 'verificationFilesAccepted', 'requestsStarted', 'requestsFinished',
  'requestsInterrupted', 'requestsRejected', 'controlResponses', 'responseBytesRead', 'finishedResponseBytes',
  'stopRequests', 'forcedClosures', 'recoveredUncertainResponses'];
let previousStatus = null, savedIdentity = null, checkpoint = null, logFd = null, eventsFd = null, lockPath = null, journalRecovery = null;
if (runDirectory) {
  mkdirSync(runDirectory, { recursive: true });
  const identityPath = path.join(runDirectory, 'identity.json'), statusPath = path.join(runDirectory, 'status.json');
  const existing = existsSync(identityPath) || existsSync(statusPath) || existsSync(path.join(runDirectory, 'events.jsonl'));
  if (existing && !options['--resume']) throw new Error('Run directory already has evidence; pass --resume with unchanged inputs or choose a new run directory.');
  if (options['--resume'] && !existsSync(identityPath)) throw new Error('No bound identity exists to resume. Preserve this attempt and choose a new run directory.');
  if (options['--resume'] && !existsSync(statusPath)) throw new Error('Durable supplier status is missing; refusing to reset cumulative counters.');
  if (options['--resume'] && existsSync(path.join(runDirectory, 'STOP'))) throw new Error('STOP is still present. Remove it explicitly before resuming.');
  if (existsSync(statusPath)) previousStatus = readJson(statusPath);
  if (existsSync(identityPath)) savedIdentity = readJson(identityPath);
  if (previousStatus && previousStatus.schema !== schema || savedIdentity && savedIdentity.schema !== schema) throw new Error('Unsupported supplier run evidence schema.');
  if (previousStatus && savedIdentity && previousStatus.runId && previousStatus.runId !== savedIdentity.runId) throw new Error('Supplier status and identity belong to different runs.');
  lockPath = path.join(runDirectory, 'run.lock');
  if (existsSync(lockPath)) {
    const lock = readJson(lockPath);
    if (!Number.isSafeInteger(lock.pid) || lock.pid <= 0) throw new Error('Invalid supplier ownership lock; inspect it before recovery.');
    let alive = true;
    try { process.kill(lock.pid, 0); } catch (error) { if (error.code === 'ESRCH') alive = false; else throw error; }
    if (alive) throw new Error(`Supplier run is still owned by PID ${lock.pid}; do not start another owner.`);
    renameSync(lockPath, path.join(runDirectory, `abandoned-lock-${attemptId}.json`));
  }
  const lock = openSync(lockPath, 'wx');
  try { writeFileSync(lock, JSON.stringify({ schema, attemptId, pid: process.pid, sessionName })); fsyncSync(lock); } finally { closeSync(lock); }
  const eventPath = path.join(runDirectory, 'events.jsonl');
  if (existsSync(eventPath)) {
    const descriptor = openSync(eventPath, 'r');
    let partial = false;
    try {
      const size = fstatSync(descriptor).size, byte = Buffer.alloc(1);
      if (size > 0) { readSync(descriptor, byte, 0, 1, size - 1); partial = byte[0] !== 10; }
    } finally { closeSync(descriptor); }
    if (partial) {
      journalRecovery = `events.interrupted-${attemptId}.jsonl`;
      renameSync(eventPath, path.join(runDirectory, journalRecovery));
    }
  }
  logFd = openSync(path.join(runDirectory, 'run.log'), 'a');
  if (options['--resume']) writeFileSync(logFd, '\n');
  eventsFd = openSync(eventPath, 'a');
}
const counters = Object.fromEntries(counterNames.map(name => {
  const value = previousStatus ? previousStatus.counters?.[name] : 0;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid durable supplier counter ${name}.`);
  return [name, value];
}));
counters.attempts++;
const active = new Map(), allowed = new Map();
let runId = savedIdentity?.runId ?? null, verification = null, server = null, verificationStream = null;
let startup = true, listening = false, listenerClosed = true, stopping = false, terminal = false, forced = false, failure = null;
let stopAt = null, drainTimer = null, pulse = null, requestSequence = 0, lastHeartbeatLog = 0, lastDisplay = 0;
let lastActivityAt = new Date().toISOString(), completedFiles = 0, completedVerificationBytes = 0, fileTotal = 0, byteTotal = 0;
let assetInventorySha256 = null;
const priorElapsed = previousStatus ? previousStatus.cumulativeElapsedMs : 0;
if (!Number.isSafeInteger(priorElapsed) || priorElapsed < 0) throw new Error('Invalid durable supplier elapsed-time counter.');
const resumeBoundary = 'Startup re-hashes every file each attempt; saved file receipts validate identities, not reusable hash state. Only client SHA-verified cache chunks are download resume units. HTTP finish is not client cache commit.';
const metrics = (completed, total, since) => {
  const elapsedMs = Math.max(0, Date.now() - since), bytesPerSecond = elapsedMs > 0 ? completed * 1000 / elapsedMs : 0;
  return { elapsedMs, bytesPerSecond, etaSeconds: bytesPerSecond > 0 ? Math.max(0, total - completed) / bytesPerSecond : null };
};
function transferStatus(item) {
  return { id: item.id, path: item.path, method: item.method, start: item.start, end: item.end, totalBytes: item.totalBytes,
    bytesRead: item.bytesRead, lastActivityAt: item.lastActivityAt, ...metrics(item.bytesRead, item.totalBytes, item.started),
    state: item.response.writableNeedDrain ? 'waiting-on-client' : Date.now() - item.lastActivity > 30000 ? 'stalled' : item.phase };
}
function snapshot(finalState) {
  return { schema, attemptId, runId, pid: process.pid, psmuxSessionName: sessionName ?? null,
    state: finalState ?? (stopping ? 'stopping' : startup ? verification ? 'verifying' : 'initializing' : active.size ? 'serving' : 'waiting'),
    phase: finalState ? 'terminal' : stopping ? verification ? 'stopping-verification' : 'draining-responses'
      : verification ? 'verifying-assets' : listening ? active.size ? 'http-ranges' : 'waiting-for-client' : 'initializing',
    modelBaseUrl: `http://127.0.0.1:${port}/local-model`, startedAt: new Date(started).toISOString(), heartbeatAt: new Date().toISOString(), lastActivityAt,
    elapsedMs: Date.now() - started, cumulativeElapsedMs: priorElapsed + Date.now() - started,
    verification: { completedFiles, totalFiles: fileTotal, completedBytes: completedVerificationBytes, totalBytes: byteTotal,
      current: verification ? { ...verification, ...metrics(verification.completedBytes, verification.totalBytes, verification.started) } : null },
    activeTransfers: [...active.values()].map(transferStatus), counters: { ...counters }, assetInventorySha256,
    stopping: { requested: stopping, requestedAt: stopAt === null ? null : new Date(stopAt).toISOString(),
      stopPollMilliseconds: 1000, drainLimitSecondsAfterAdmissionCloses: 30, forced },
    failure, spendUsd: 0, resumeBoundary,
    byteCounterScope: 'Server source bytes read/offered; finishedResponseBytes means HTTP writable finish only, never client verification or storage.',
    crashAccounting: 'Counters resume from durable status snapshots; unflushed observations after an abrupt death are unknown, not assumed successful.',
    stopFile: runDirectory ? path.join(runDirectory, 'STOP') : null };
}
function persistStatus(finalState) {
  const value = snapshot(finalState);
  if (runDirectory) atomic(path.join(runDirectory, 'status.json'), value);
  return value;
}
function emit(type, detail = {}, { activity = true, progress = false } = {}) {
  const at = new Date().toISOString();
  if (activity) lastActivityAt = at;
  // Status is the authoritative cumulative checkpoint, committed before its observational event.
  persistStatus();
  const event = { at, attemptId, runId, type, detail, counters: { ...counters } };
  const line = JSON.stringify(event);
  if (eventsFd !== null) {
    writeFileSync(eventsFd, `${line}\n`); writeFileSync(logFd, `${at} ${type} ${JSON.stringify(detail)}\n`);
    if (!progress) { fsyncSync(eventsFd); fsyncSync(logFd); }
  }
  if (!progress || Date.now() - lastDisplay >= 1000) {
    lastDisplay = Date.now();
    console.log(`${at} ${type} ${JSON.stringify(detail)}`);
  }
}
function finish(code, state) {
  if (terminal) return;
  terminal = true;
  clearInterval(pulse); clearTimeout(drainTimer);
  emit('terminal', { state, exitCode: code, forced, unfinishedTransfers: active.size, failure, resumeBoundary });
  const status = persistStatus(state);
  if (runDirectory) {
    atomic(path.join(runDirectory, `exit-${attemptId}.json`), { ...status, exitCode: code, finishedAt: new Date().toISOString() });
    fsyncSync(eventsFd); fsyncSync(logFd); closeSync(eventsFd); closeSync(logFd);
    unlinkSync(lockPath);
  }
  process.exit(code);
}
function maybeFinish() {
  if (stopping && !startup && listenerClosed && active.size === 0) finish(failure || forced ? 1 : 75, failure ? 'failed' : forced ? 'stopped-forced' : 'stopped');
}
function forceStop() {
  if (terminal) return;
  forced = true;
  counters.forcedClosures += active.size;
  const unfinishedTransfers = [...active.values()].map(transferStatus);
  verificationStream?.destroy();
  for (const item of active.values()) { item.stream?.destroy(); item.response.destroy(); }
  server?.closeAllConnections();
  emit('forced-close', { unfinishedTransfers, initializationInFlight: startup,
    risk: 'Unfinished ranges may be truncated; client must reconcile its SHA-verified chunk cache. No cache completion is inferred.' });
  setImmediate(() => finish(1, failure ? 'failed' : 'stopped-forced'));
}
class StopRequested extends Error {}
function requestStop(reason, error = null) {
  if (terminal) return;
  if (error) failure = { name: error.name ?? 'Error', code: error.code ?? null, message: String(error.message ?? error) };
  if (stopping) { if (error) emit('failure', failure); maybeFinish(); return; }
  stopping = true; stopAt = Date.now(); counters.stopRequests++;
  emit('stopping', { reason, failure, drainLimitSeconds: 30, activeResponses: active.size, resumeBoundary });
  drainTimer = setTimeout(forceStop, Math.max(0, stopAt + 30000 - Date.now()));
  verificationStream?.destroy(new StopRequested('Verification stopped before another file is admitted.'));
  if (server) { server.close(() => { listenerClosed = true; listening = false; maybeFinish(); }); server.closeIdleConnections(); }
  maybeFinish();
}
function assertAdmitted() { if (stopping) throw new StopRequested('Supplier admission is closed.'); }
function fingerprint(info) {
  return { bytes: info.size, device: String(info.dev), inode: String(info.ino), mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs };
}
async function describeFile(root, relative, expected) {
  if (typeof relative !== 'string' || !relative || /[\\%:?#\x00-\x1f\x7f]/.test(relative) || relative.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Unsafe supplier file path.');
  const filename = await realpath(path.join(root, relative)), inside = path.relative(root, filename), info = await stat(filename);
  if (!inside || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) throw new Error(`Supplier path escapes source directory: ${relative}`);
  if (!info.isFile() || !Number.isSafeInteger(info.size) || info.size <= 0) throw new Error(`Supplier file is not a non-empty regular file: ${relative}`);
  return { relative, filename, bytes: info.size, expectedSha256: expected?.sha256 ?? null, expectedBytes: expected?.bytes ?? info.size, fingerprint: fingerprint(info) };
}
async function verifyFile(file) {
  assertAdmitted();
  verification = { path: file.relative, completedBytes: 0, totalBytes: file.bytes, started: Date.now() };
  emit('verification-start', { path: file.relative, totalBytes: file.bytes, completedFiles, totalFiles: fileTotal });
  const digest = createHash('sha256');
  let lastProgress = 0;
  verificationStream = createReadStream(file.filename, { highWaterMark: 1024 * 1024 });
  try {
    for await (const chunk of verificationStream) {
      assertAdmitted(); digest.update(chunk);
      verification.completedBytes += chunk.byteLength; counters.verificationBytesRead += chunk.byteLength;
      lastActivityAt = new Date().toISOString();
      if (Date.now() - lastProgress >= 500) {
        lastProgress = Date.now();
        emit('verification-bytes', { ...verification, ...metrics(verification.completedBytes, file.bytes, verification.started) }, { progress: true });
      }
    }
  } finally { verificationStream = null; }
  assertAdmitted();
  const sha256 = digest.digest('hex'), previous = checkpoint?.files[file.relative];
  if (verification.completedBytes !== file.bytes || file.bytes !== file.expectedBytes ||
      file.expectedSha256 && sha256 !== file.expectedSha256 || previous && (previous.sha256 !== sha256 || previous.bytes !== file.bytes) ||
      canonical(fingerprint(await stat(file.filename))) !== canonical(file.fingerprint)) throw new Error(`Supplier byte identity changed or SHA-256 mismatch: ${file.relative}`);
  allowed.set(file.relative, { ...file, sha256, etag: `"${sha256}"` });
  counters.verificationFilesAccepted++; completedFiles++; completedVerificationBytes += file.bytes;
  if (checkpoint) {
    checkpoint.files[file.relative] = { sha256, bytes: file.bytes };
    atomic(path.join(runDirectory, 'verified-files.json'), checkpoint);
  }
  emit('verification-complete', { path: file.relative, sha256, bytes: file.bytes, completedFiles, totalFiles: fileTotal });
  verification = null;
}
function reject(response, status, message = '') {
  counters.requestsRejected++;
  response.writeHead(status); response.end(message);
  emit('http-rejected', { status });
}
function beginTransfer(request, response, file, start, end) {
  const item = { id: `${attemptId}:${++requestSequence}`, path: file.relative, method: request.method, start, end,
    totalBytes: request.method === 'HEAD' ? 0 : end - start + 1, bytesRead: 0, started: Date.now(),
    lastActivity: Date.now(), lastActivityAt: new Date().toISOString(), lastProgress: 0, phase: 'preparing-response', response, stream: null };
  active.set(item.id, item); counters.requestsStarted++;
  let settled = false;
  const settle = finished => {
    if (settled || terminal) return;
    settled = true;
    item.stream?.destroy(); active.delete(item.id);
    if (finished) { counters.requestsFinished++; counters.finishedResponseBytes += item.totalBytes; }
    else counters.requestsInterrupted++;
    emit(finished ? 'http-finished' : 'http-interrupted', { ...transferStatus(item), state: finished ? 'finished' : 'interrupted', clientCacheCommitted: 'unknown' });
    maybeFinish();
  };
  response.once('finish', () => settle(true));
  response.once('close', () => settle(response.writableFinished));
  response.once('error', () => { response.destroy(); settle(false); });
  emit('http-start', transferStatus(item));
  return item;
}
function sourceBytes(item, count) {
  item.bytesRead += count; counters.responseBytesRead += count;
  item.lastActivity = Date.now(); item.lastActivityAt = lastActivityAt = new Date().toISOString();
  if (Date.now() - item.lastProgress >= 500) {
    item.lastProgress = Date.now(); emit('http-range-bytes', transferStatus(item), { progress: true });
  }
}

async function main() {
  const bundleRoot = await realpath(path.resolve(options['--bundle']));
  const sampleRoot = options['--sample-dir'] ? await realpath(path.resolve(options['--sample-dir'])) : bundleRoot;
  const scriptBytes = await readFile(fileURLToPath(import.meta.url));
  const releaseBytes = await readFile(new URL('../model-release.json', import.meta.url)), release = JSON.parse(releaseBytes);
  const expectedFiles = { ...release.resources, ...release.graphs }, required = Object.keys(expectedFiles);
  const manifestBytes = await readFile(path.join(bundleRoot, 'manifest.json')), manifest = JSON.parse(manifestBytes);
  const sourceKeys = ['checkpointConfigSha256', 'checkpointSha256', 'frontendSha256', 'graphSha256', 'segmentationSha256', 'sidecarSha256', 'verificationSha256'];
  if (manifest.schema !== release.bundleSchema || manifest.schema !== 'babel-e2e-tag-bundle-v2' ||
      manifest.releaseId !== release.id || manifest.targetBytes !== release.bundleTargetBytes ||
      !Array.isArray(manifest.files) || !Number.isSafeInteger(manifest.totalBytes) || manifest.totalBytes <= 0 || manifest.totalBytes > manifest.targetBytes ||
      !manifest.source || Object.keys(manifest.source).length !== 1 || !manifest.source.e2e ||
      JSON.stringify(Object.keys(manifest.source.e2e).sort()) !== JSON.stringify(sourceKeys) ||
      sourceKeys.some(key => manifest.source.e2e[key] !== release.e2e[key]) ||
      release.graphs['e2e/e2e-tag.fp16.onnx'] !== release.e2e.graphSha256 || release.resources['e2e/e2e-tag.json'] !== release.e2e.sidecarSha256 ||
      release.resources['e2e/asr-frontend.json'] !== release.e2e.frontendSha256 || release.resources['e2e/segmentation.json'] !== release.e2e.segmentationSha256 ||
      release.resources['e2e/verification.json'] !== release.e2e.verificationSha256 ||
      JSON.stringify(Object.keys(release.graphs).sort()) !== JSON.stringify(['e2e/e2e-tag.fp16.onnx', 'e2e/edges.onnx', 'e2e/segmentation.onnx'])) throw new Error('Bundle must match the pinned e2e-tag release');
  const files = [], names = new Set();
  let totalBytes = 0;
  for (const file of manifest.files) {
    if (names.has(file.path) || !Object.hasOwn(expectedFiles, file.path) || file.sha256 !== expectedFiles[file.path] ||
        !Number.isSafeInteger(file.bytes) || file.bytes <= 0) throw new Error('Duplicate, unpinned or invalid model file.');
    names.add(file.path); files.push(await describeFile(bundleRoot, file.path, file)); totalBytes += file.bytes;
  }
  if (totalBytes !== manifest.totalBytes || manifest.files.length !== required.length || required.some(name => !names.has(name))) throw new Error('Manifest does not describe exactly the pinned e2e-tag file closure');
  files.push(await describeFile(bundleRoot, 'manifest.json', { bytes: manifestBytes.byteLength, sha256: hash(manifestBytes) }));
  const sampleNames = ['sample-russian-15s.wav', 'sample-russian-15s-license.txt'];
  const samplePresent = await Promise.all(sampleNames.map(async name => {
    try { return (await stat(path.join(sampleRoot, name))).isFile(); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  }));
  if (options['--sample-dir'] || samplePresent.some(Boolean)) {
    if (!samplePresent.every(Boolean)) throw new Error('Authorized sample requires both WAV and license files');
    for (const name of sampleNames) files.push(await describeFile(sampleRoot, name));
  }
  const binding = { schema, scriptSha256: hash(scriptBytes), releaseSha256: hash(releaseBytes), manifestSha256: hash(manifestBytes),
    nodeVersion: process.version, port, bundleRoot, sampleRoot, files: [...files].sort((a, b) => a.relative.localeCompare(b.relative)) };
  const candidateRunId = hash(canonical(binding));
  if (savedIdentity && (savedIdentity.runId !== candidateRunId || canonical(savedIdentity.binding) !== canonical(binding))) throw new Error('Supplier inputs/script/config changed; refusing resume. Preserve this run and use a new run directory.');
  runId = candidateRunId;
  if (runDirectory) {
    if (!savedIdentity) atomic(path.join(runDirectory, 'identity.json'), { schema, runId, binding });
    const checkpointPath = path.join(runDirectory, 'verified-files.json');
    if (!existsSync(checkpointPath) && counters.verificationFilesAccepted > 0) throw new Error('Completed file-verification receipts are missing; refusing to reset the checkpoint.');
    checkpoint = existsSync(checkpointPath) ? readJson(checkpointPath) : { schema, runId, files: {} };
    if (checkpoint.schema !== schema || checkpoint.runId !== runId || !checkpoint.files ||
        typeof checkpoint.files !== 'object' || Array.isArray(checkpoint.files)) throw new Error('Invalid supplier file-verification checkpoint.');
  }
  fileTotal = files.length; byteTotal = files.reduce((sum, file) => sum + file.bytes, 0);
  emit('identity-bound', { runId, files: fileTotal, bytes: byteTotal, resumed: Boolean(options['--resume']), resumeBoundary });
  for (const file of files) await verifyFile(file);
  assetInventorySha256 = hash(canonical(Object.fromEntries([...allowed].map(([name, file]) => [name, { sha256: file.sha256, bytes: file.bytes }]))));
  if (samplePresent.every(Boolean)) {
    const sampleBytes = await readFile(allowed.get(sampleNames[0]).filename);
    if (sampleBytes.toString('ascii', 0, 4) !== 'RIFF' || sampleBytes.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Authorized sample must be a PCM WAV');
    let byteRate = 0, dataBytes = 0;
    for (let cursor = 12; cursor + 8 <= sampleBytes.length;) {
      const id = sampleBytes.toString('ascii', cursor, cursor + 4), bytes = sampleBytes.readUInt32LE(cursor + 4);
      if (cursor + 8 + bytes > sampleBytes.length) throw new Error('Truncated sample WAV');
      if (id === 'fmt ') {
        if (bytes < 16 || sampleBytes.readUInt16LE(cursor + 8) !== 1 || sampleBytes.readUInt16LE(cursor + 10) !== 1 || sampleBytes.readUInt32LE(cursor + 12) !== 16000 || sampleBytes.readUInt16LE(cursor + 22) !== 16) throw new Error('Authorized sample must be mono 16 kHz PCM16');
        byteRate = sampleBytes.readUInt32LE(cursor + 16);
      }
      if (id === 'data') dataBytes += bytes;
      cursor += 8 + bytes + (bytes % 2);
    }
    if (byteRate !== 32000 || dataBytes <= 0 || dataBytes / byteRate > 15) throw new Error('Authorized sample must contain no more than 15 seconds of audio');
    const license = await readFile(allowed.get(sampleNames[1]).filename, 'utf8');
    if (!/Public Domain/.test(license) || !license.includes('https://archive.org/details/aesops_fables_russian_0905_librivox')) throw new Error('Sample requires the existing LibriVox public-domain source/license declaration');
  }
  assertAdmitted();
  const types = { '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.yaml': 'application/yaml', '.zip': 'application/zip', '.wav': 'audio/wav' };
  server = createServer((request, response) => {
    void handle(request, response).catch(error => { response.destroy(); requestStop('request-failed', error); });
  });
  listenerClosed = false;
  async function handle(request, response) {
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', 'Range');
    response.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, ETag');
    if (stopping) { response.setHeader('Connection', 'close'); reject(response, 503, 'Supplier stopping'); return; }
    if (request.method === 'OPTIONS') { counters.controlResponses++; response.writeHead(204); response.end(); emit('http-control', { status: 204 }); return; }
    if (!['GET', 'HEAD'].includes(request.method)) { response.setHeader('Allow', 'GET, HEAD, OPTIONS'); reject(response, 405, 'Static model supplier only'); return; }
    let pathname;
    try {
      pathname = decodeURIComponent((request.url ?? '').split('?')[0]);
      if (pathname.includes('%') || /[\\\x00-\x1f\x7f]/.test(pathname) || pathname.split('/').some(part => part === '.' || part === '..')) throw new Error('Unsafe path');
    } catch { reject(response, 400, 'Invalid supplier path'); return; }
    const relative = pathname.startsWith('/local-model/') ? pathname.slice('/local-model/'.length) : '', file = allowed.get(relative);
    if (!file) { reject(response, 404, 'No model file at this path'); return; }
    let start = 0, end = file.bytes - 1, status = 200;
    if (request.headers.range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range);
      if (!match || !match[1] && !match[2]) { response.setHeader('Content-Range', `bytes */${file.bytes}`); reject(response, 416); return; }
      if (!match[1]) {
        const suffix = Number(match[2]);
        start = Math.max(0, file.bytes - suffix);
        if (!Number.isSafeInteger(suffix) || suffix <= 0) start = file.bytes;
      } else { start = Number(match[1]); end = match[2] ? Math.min(Number(match[2]), end) : end; }
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= file.bytes || end < start) { response.setHeader('Content-Range', `bytes */${file.bytes}`); reject(response, 416); return; }
      status = 206;
      response.setHeader('Content-Range', `bytes ${start}-${end}/${file.bytes}`);
    }
    const transfer = beginTransfer(request, response, file, start, end);
    // Startup proved bytes; inputs must remain immutable while serving. The client
    // still verifies every chunk/file hash and owns the definitive cache receipt.
    if (canonical(fingerprint(await stat(file.filename))) !== canonical(file.fingerprint) || await realpath(file.filename) !== file.filename) throw new Error(`Supplier input changed while serving: ${relative}`);
    if (response.destroyed || terminal) return;
    response.setHeader('Accept-Ranges', 'bytes'); response.setHeader('ETag', file.etag);
    response.setHeader('Cache-Control', 'no-store, no-transform'); response.setHeader('Content-Encoding', 'identity');
    response.setHeader('Content-Type', types[path.extname(relative)] ?? 'application/octet-stream');
    response.setHeader('Content-Length', end - start + 1); response.writeHead(status);
    transfer.phase = 'streaming';
    if (request.method === 'HEAD') { response.end(); return; }
    if (relative === 'manifest.json') { sourceBytes(transfer, end - start + 1); response.end(manifestBytes.subarray(start, end + 1)); return; }
    transfer.stream = createReadStream(file.filename, { start, end });
    transfer.stream.on('data', chunk => sourceBytes(transfer, chunk.byteLength));
    transfer.stream.on('error', error => { response.destroy(); requestStop('asset-read-failed', error); });
    transfer.stream.pipe(response);
  }
  server.on('error', error => requestStop('server-error', error));
  server.on('close', () => {
    listening = false; listenerClosed = true;
    if (!stopping) requestStop('unexpected-server-close', new Error('Supplier listener closed without a stop request.'));
    else maybeFinish();
  });
  const ready = Promise.withResolvers();
  server.once('listening', ready.resolve); server.once('error', ready.reject);
  server.listen(port, '127.0.0.1');
  await ready.promise;
  listening = true;
  if (stopping) { server.close(() => { listenerClosed = true; listening = false; maybeFinish(); }); server.closeIdleConnections(); return; }
  emit('listening', { modelBaseUrl: `http://127.0.0.1:${port}/local-model`, verifiedModelBytes: totalBytes, files: allowed.size,
    assetInventorySha256, inferenceApi: false, uploadApi: false, resumeBoundary });
}

process.on('SIGINT', () => requestStop('SIGINT'));
process.on('SIGTERM', () => requestStop('SIGTERM'));
process.on('uncaughtException', error => {
  try { requestStop('uncaught-exception', error); } catch { console.error('Supplier durable logging failed; force-closing owned responses.'); server?.closeAllConnections(); process.exit(1); }
});
process.on('unhandledRejection', error => requestStop('unhandled-rejection', error instanceof Error ? error : new Error(String(error))));
try {
  if (previousStatus && !['stopped', 'stopped-forced', 'failed'].includes(previousStatus.state)) {
    counters.recoveredUncertainResponses += previousStatus.activeTransfers?.length ?? 0;
    atomic(path.join(runDirectory, `exit-recovered-${attemptId}.json`), { previousAttemptId: previousStatus.attemptId,
      recoveredAt: new Date().toISOString(), exitCode: null, state: 'interrupted', previousStatus,
      warning: 'Previous process exit and client commits are unknown. Retained counters are durable observations only.' });
  }
  emit('attempt-start', { resumed: Boolean(options['--resume']), psmuxSessionName: sessionName ?? null, runDirectory, journalRecovery, resumeBoundary });
  pulse = setInterval(() => {
    if (terminal) return;
    if (!stopping && runDirectory && existsSync(path.join(runDirectory, 'STOP'))) requestStop('STOP file');
    if (Date.now() - lastHeartbeatLog >= 5000) {
      lastHeartbeatLog = Date.now();
      emit('heartbeat', { state: snapshot().state, activeResponses: active.size, lastActivityAt,
        transfers: [...active.values()].map(transferStatus) }, { activity: false });
    } else persistStatus();
  }, 1000);
  if (runDirectory && existsSync(path.join(runDirectory, 'STOP'))) requestStop('STOP present at admission');
  await main();
  startup = false;
  if (!stopping) emit('waiting-for-client', { activeResponses: active.size }, { activity: false });
  maybeFinish();
} catch (error) {
  startup = false;
  if (error instanceof StopRequested && stopping) maybeFinish();
  else requestStop('initialization-failed', error);
}
