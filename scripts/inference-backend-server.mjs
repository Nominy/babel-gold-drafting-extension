// Explicit, operator-owned private service. Never registers with the public volunteer swarm.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile, rename, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// Bundled into the artifact's server.mjs by scripts/build-inference-backend.mjs.
import { isMultiPeerMode, isSpeakerLaneFieldName, MAX_SPEAKER_LANES } from '@nominy/babel-inference-core/contracts';
import { LEARNED_SEGMENTATION_MAX_LANES, LearnedSegmentationLaneLimitError, SpeakerLaneLimitError } from '@nominy/babel-inference-core/lane-errors';

const root = path.dirname(fileURLToPath(import.meta.url));
const run = path.resolve(process.env.BABEL_E2E_RUN_DIR || path.join(root, 'run'));
const secret = process.env.BABEL_E2E_REMOTE_KEY || '';
const port = Number(process.env.BABEL_E2E_PORT || 8768);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid BABEL_E2E_PORT.');
if (!process.env.BABEL_INFERENCE_PROFILE) throw new Error('Set BABEL_INFERENCE_PROFILE to a dedicated browser profile.');
const release = JSON.parse(await readFile(path.join(root, 'model-release.json'), 'utf8'));
await mkdir(path.join(run, 'results'), { recursive: true, mode: 0o700 });
const startedAt = Date.now(), jobs = new Map(), pending = new Map();
let capability, worker, closing = false, phase = 'initializing', chain = Promise.resolve(), inflight = 0, completed = 0, terminalExitCode = null;
let statusWrite = Promise.resolve();
const hash = value => createHash('sha256').update(value).digest('hex');
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' &&
  Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const canonical = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
async function atomic(file, value) {
  const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
  // Windows readers/antivirus may briefly hold the destination without delete sharing.
  // Keep the prior checkpoint intact; retry only the atomic replacement, not inference.
  for (let attempt = 0; ; attempt++) {
    try { await rename(temporary, file); return; }
    catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt === 10) throw error;
      await new Promise(resolve => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
}
function event(type, values = {}) {
  const item = { time: new Date().toISOString(), type, ...values };
  console.log(JSON.stringify(item));
  statusWrite = statusWrite.then(async () => {
    await appendFile(path.join(run, 'events.jsonl'), `${JSON.stringify(item)}\n`, { mode: 0o600 });
    await atomic(path.join(run, 'status.json'), { phase, startedAt, heartbeat: item.time, elapsedSeconds: (Date.now() - startedAt) / 1000,
      completed, inflight, queued: [...jobs.values()].filter(job => job.status === 'queued').length,
      tasks: [...jobs.values()].map(({ requestId, status, progress, startedAt }) => ({ requestId, status, progress, startedAt })),
      etaSeconds: null, cost: 0, exitCode: terminalExitCode, lastEvent: type });
    await atomic(path.join(run, 'counts.json'), { completed });
  });
  statusWrite.catch(error => { console.error('Durable service status failed:', error.code || error.name); void stop(1); });
}
function rpc(operation, values = {}, onProgress) {
  if (!worker || worker.exitCode !== null) return Promise.reject(new Error('GPU browser worker is unavailable.'));
  const id = randomBytes(16).toString('hex');
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pending.delete(id); reject(new Error('GPU browser worker timed out; service is stopping.')); void stop(1);
    }, 840000);
    pending.set(id, { resolve, reject, timeout, onProgress });
    worker.stdin.write(`${JSON.stringify({ id, operation, ...values })}\n`, error => {
      if (error) { clearTimeout(timeout); pending.delete(id); reject(error); }
    });
  });
}
function requireResult(result) {
  const model = result?.models, execution = model?.execution;
  if (model?.release !== release.id || execution?.provider !== 'webgpu' || execution.observedNeuralCpuFallback !== false ||
      model.e2e?.audio !== 'original' || model.e2e?.llm !== false) {
    throw new Error('GPU browser returned an incompatible model execution.');
  }
  return result;
}
function fail(status, message) { throw Object.assign(new Error(message), { status }); }
function owner(request) {
  const authorization = request.headers.authorization || '';
  if (!/^Bearer [A-Za-z0-9_-]{43,128}$/.test(authorization)) fail(401, 'A per-task bearer capability is required.');
  return authorization.slice(7);
}
function receiptFile(taskId, token) { return path.join(run, 'results', `${hash(`${taskId}\0${token}`)}.json`); }
async function load(taskId, token) {
  try {
    const record = JSON.parse(await readFile(receiptFile(taskId, token), 'utf8'));
    if (record.identity !== hash(canonical(capability)) || record.taskId !== taskId || record.owner !== hash(token)) return null;
    requireResult(record.timing);
    if (record.draft) requireResult(record.draft);
    return record;
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
async function body(request, maxBytes) {
  const chunks = []; let bytes = 0;
  for await (const chunk of request) { bytes += chunk.length; if (bytes > maxBytes) fail(413, 'Request exceeds size limit.'); chunks.push(chunk); }
  return Buffer.concat(chunks, bytes);
}
async function jsonBody(request) {
  try { return JSON.parse((await body(request, 1024 * 1024)).toString('utf8')); }
  catch (error) { if (error.status) throw error; fail(422, 'Invalid JSON body.'); }
}
function taskId(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 256 || /[\x00-\x1f]/.test(value)) fail(422, 'Invalid task identity.');
  return value;
}
function enqueue(requestId, token, operation, execute) {
  if (jobs.has(requestId)) fail(409, 'Request ID is already registered.');
  if (jobs.size >= 128) for (const [id, job] of jobs) { if (job.status === 'completed' || job.status === 'failed') { jobs.delete(id); break; } }
  const job = { requestId, owner: hash(token), status: 'queued', startedAt: Date.now(), progress: null };
  jobs.set(requestId, job); event('queued', { requestId, operation });
  const result = chain.then(async () => {
    job.status = 'running'; job.startedAt = Date.now(); event('running', { requestId, operation });
    try {
      const value = await execute(progress => { job.progress = progress; event('progress', { requestId, operation, progress }); });
      job.status = 'completed'; completed++; event('completed', { requestId, operation }); return value;
    } catch (error) { job.status = 'failed'; event('failed', { requestId, operation, error: error.status ? error.message : 'GPU operation failed' }); throw error; }
  });
  chain = result.catch(() => {});
  return result;
}
function reply(response, status, value) { response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(value)); }
const service = createServer(async (request, response) => {
  const origin = request.headers.origin;
  if (origin && /^(?:chrome-extension:\/\/[a-p]{32}|https:\/\/dashboard\.babel\.audio|http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?)$/.test(origin)) {
    response.setHeader('Access-Control-Allow-Origin', origin); response.setHeader('Vary', 'Origin');
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Babel-E2E-Release, X-Babel-Remote-Key, X-Babel-Request-Id, X-Babel-Local-Engine');
  }
  if (request.method === 'OPTIONS') { response.writeHead(204); response.end(); return; }
  try {
    if (secret && !equal(request.headers['x-babel-remote-key'], secret)) fail(401, 'Remote GPU authentication failed.');
    if (closing || !capability) fail(503, 'Shared E2E GPU server is initializing or stopping.');
    const url = new URL(request.url, 'http://localhost');
    if (request.method === 'GET' && url.pathname === '/v1/e2e/capabilities') { reply(response, 200, capability); return; }
    if (request.headers['x-babel-e2e-release'] !== release.id) fail(426, 'A matching shared E2E client release is required.');
    const token = owner(request);
    if (request.method === 'GET' && url.pathname.startsWith('/v1/e2e/queue/')) {
      const job = jobs.get(decodeURIComponent(url.pathname.slice('/v1/e2e/queue/'.length)));
      if (!job || !equal(job.owner, hash(token))) fail(404, 'Request ID not found.');
      const queued = [...jobs.values()].filter(item => item.status === 'queued');
      reply(response, 200, { requestId: job.requestId, status: job.status, position: job.status === 'queued' ? queued.indexOf(job) + 1 : 0,
        queuedCount: queued.length, progress: job.progress }); return;
    }
    if (request.method !== 'POST') fail(404, 'Shared E2E route not found.');
    if (inflight >= 3) fail(429, 'Shared E2E server is at capacity.');
    inflight++;
    try {
      if (url.pathname === '/v1/e2e/timing/lookup' || url.pathname === '/v1/e2e/draft') {
        const value = await jsonBody(request), id = taskId(value.taskId), record = await load(id, token);
        if (!record) fail(404, 'No matching completed shared E2E recording; recapture Original audio.');
        if (url.pathname.endsWith('/lookup')) { reply(response, 200, { ...record.timing, accessToken: token }); return; }
        if (!value.options?.preserveRows) {
          if (!record.draft) record.draft = await enqueue(randomBytes(16).toString('hex'), token, 'draft', async () => {
            const draft = requireResult(await rpc('draft', { timing: record.timing }));
            await atomic(receiptFile(id, token), { ...record, draft }); return draft;
          });
          reply(response, 200, record.draft); return;
        }
        const rows = value.options.preserveRows;
        if (!Array.isArray(rows) || !rows.length || rows.length > 10000 || rows.some(row => typeof row.rowId !== 'string' ||
            typeof row.speakerKey !== 'string' || !Number.isFinite(row.startSeconds) || !Number.isFinite(row.endSeconds) || row.startSeconds < 0 || row.endSeconds <= row.startSeconds)) fail(422, 'Invalid preserved rows.');
        const result = await enqueue(randomBytes(16).toString('hex'), token, 'draft', async () =>
          requireResult(await rpc('draft', { timing: record.timing, options: { preserveRows: rows } })));
        reply(response, 200, result); return;
      }
      if (url.pathname !== '/v1/e2e/transcribe') fail(404, 'Shared E2E route not found.');
      const requestId = request.headers['x-babel-request-id'];
      if (typeof requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(requestId)) fail(422, 'A safe request ID is required.');
      const bytes = await body(request, 500 * 1024 * 1024);
      let form;
      try { form = await new Request('http://localhost', { method: 'POST', headers: { 'Content-Type': request.headers['content-type'] || '' }, body: bytes }).formData(); }
      catch { fail(422, 'Expected multipart Original WAV audio.'); }
      const payloads = form.getAll('payload');
      if (payloads.length !== 1 || typeof payloads[0] !== 'string') fail(422, 'Exactly one payload is required.');
      let payload;
      try { payload = JSON.parse(payloads[0]); } catch { fail(422, 'Invalid audio payload.'); }
      const id = taskId(payload.taskId), tracks = payload.tracks;
      if (Array.isArray(tracks) && tracks.length > MAX_SPEAKER_LANES) fail(422, new SpeakerLaneLimitError(tracks.length).message);
      if (!Array.isArray(tracks) || tracks.length < 1 || new Set(tracks.map(track => track.lane)).size !== tracks.length ||
          new Set(tracks.map(track => track.fieldName)).size !== tracks.length || tracks.some(track => typeof track.lane !== 'string' || !track.lane.trim() || track.lane.length > 128 ||
          !isSpeakerLaneFieldName(track.fieldName)) || [...form.keys()].length !== tracks.length + 1) fail(422, `Expected 1–${MAX_SPEAKER_LANES} distinct Original lanes.`);
      // The runtime's learned segmentation reads one peer lane: 3+ lanes need the client's explicit multiPeer mode,
      // else refuse before queueing GPU work, with its own message. One or two lanes never carry a mode.
      const multiPeer = tracks.length > LEARNED_SEGMENTATION_MAX_LANES ? payload.multiPeer : undefined;
      if (tracks.length > LEARNED_SEGMENTATION_MAX_LANES && !isMultiPeerMode(multiPeer)) {
        fail(422, new LearnedSegmentationLaneLimitError(tracks.length).message);
      }
      const temporary = await mkdtemp(path.join(tmpdir(), 'babel-e2e-'));
      try {
        const paths = {}, digests = [];
        for (const track of tracks) {
          const files = form.getAll(track.fieldName), file = files[0];
          if (files.length !== 1 || !file || typeof file === 'string' || !file.size || file.size > 240 * 1024 * 1024) fail(422, 'Missing or oversized Original WAV track.');
          const audio = Buffer.from(await file.arrayBuffer());
          if (audio.toString('ascii', 0, 4) !== 'RIFF' || audio.toString('ascii', 8, 12) !== 'WAVE') fail(422, 'Original tracks must be WAV audio.');
          paths[track.fieldName] = path.join(temporary, `${track.fieldName.replace(':', '-')}.wav`);
          await writeFile(paths[track.fieldName], audio, { mode: 0o600 }); digests.push({ lane: track.lane, sha256: hash(audio) });
        }
        const input = hash(canonical(multiPeer ? { digests, multiPeer } : digests)), cached = await load(id, token);
        if (cached?.input === input) { reply(response, 200, { ...cached.timing, accessToken: token }); return; }
        const record = await enqueue(requestId, token, 'transcribe', async onProgress => {
          const timing = requireResult(await rpc('transcribe', { payload: { taskId: id, tracks, ...(multiPeer ? { multiPeer } : {}) }, paths }, onProgress));
          if (timing.taskId !== id || canonical(timing.tracks.map(track => track.lane)) !== canonical(tracks.map(track => track.lane))) throw new Error('GPU result lost lane ownership.');
          const result = { identity: hash(canonical(capability)), taskId: id, owner: hash(token), input, timing };
          await atomic(receiptFile(id, token), result);
          event('checkpoint', { requestId, stage: 'timing', completedLanes: timing.tracks.length });
          const draft = requireResult(await rpc('draft', { timing }));
          await atomic(receiptFile(id, token), { ...result, draft }); return { ...result, draft };
        });
        reply(response, 200, { ...record.timing, accessToken: token });
      } finally { await rm(temporary, { recursive: true, force: true }); }
    } finally { inflight--; }
  } catch (error) { if (!response.headersSent) reply(response, error.status || 503, { detail: error.status ? error.message : 'Shared E2E GPU operation failed. Inspect the private server logs; no legacy fallback was used.' }); }
});
service.requestTimeout = 60000;
service.headersTimeout = 15000;
async function stop(code = 0) {
  if (closing) return;
  closing = true; phase = 'stopping'; event('stopping', { drainBoundSeconds: 5110 });
  const deadline = setTimeout(async () => {
    worker?.kill();
    terminalExitCode = 1; phase = 'failed'; event('drain-timeout', { exitCode: 1, incompleteRequestsRequireRecapture: true });
    await statusWrite.catch(() => {}); process.exit(1);
  }, 5110000);
  if (service.listening) service.close();
  await chain;
  while (inflight) await new Promise(resolve => setTimeout(resolve, 100));
  worker?.stdin.end();
  if (worker && worker.exitCode === null) await new Promise(resolve => worker.once('exit', resolve));
  terminalExitCode = code; phase = code ? 'failed' : 'stopped'; event(phase, { exitCode: code }); await statusWrite;
  clearTimeout(deadline);
  clearInterval(heartbeat); process.exit(code);
}
const heartbeat = setInterval(() => {
  event('heartbeat');
  void stat(path.join(run, 'STOP')).then(() => stop()).catch(error => { if (error.code !== 'ENOENT') void stop(1); });
}, 1000);
process.on('SIGINT', () => { void stop(); }); process.on('SIGTERM', () => { void stop(); });
try {
  try { completed = Number(JSON.parse(await readFile(path.join(run, 'counts.json'), 'utf8')).completed) || 0; } catch (error) { if (error.code !== 'ENOENT') throw error; }
  event('initializing', { runDirectory: run, worker: 'dedicated-chromium-private-rpc' });
  worker = spawn(process.execPath, [path.join(root, 'worker.mjs')], { stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
  worker.stderr.on('data', chunk => {
    process.stderr.write(chunk);
    statusWrite = statusWrite.then(() => appendFile(path.join(run, 'worker-stderr.log'), chunk, { mode: 0o600 }));
  });
  worker.once('exit', code => {
    for (const entry of pending.values()) { clearTimeout(entry.timeout); entry.reject(new Error('Dedicated GPU browser worker exited.')); }
    pending.clear(); if (!closing) { event('worker-exit', { exitCode: code }); void stop(1); }
  });
  createInterface({ input: worker.stdout }).on('line', line => {
    try {
      const value = JSON.parse(line), entry = pending.get(value.id);
      if (!entry) throw new Error('RPC ownership mismatch.');
      if (value.progress) { entry.onProgress?.(value.progress); return; }
      pending.delete(value.id); clearTimeout(entry.timeout);
      if (value.error) entry.reject(new Error(value.error)); else entry.resolve(value.result);
    } catch { event('rpc-invalid'); void stop(1); }
  });
  capability = await rpc('prepareE2E', { allowPrivateValidation: process.env.BABEL_E2E_ALLOW_PRIVATE_VALIDATION === '1' },
    progress => event('initializing-progress', { progress }));
  if (capability?.ready !== true || capability.protocol !== 'babel-shared-e2e-webgpu-v1' || capability.release !== release.id ||
      capability.provider !== 'webgpu' || capability.neuralCpuFallback !== false || capability.audio !== 'original' || capability.llm !== false) throw new Error('Browser runtime did not initialize the shared E2E protocol.');
  if (closing) throw new Error('Service stopped during GPU initialization.');
  await new Promise((resolve, reject) => { service.once('error', reject); service.listen(port, '127.0.0.1', resolve); });
  phase = 'running'; event('ready', { address: `http://127.0.0.1:${port}`, release: release.id, privateValidation: capability.privateValidation });
} catch (error) { console.error(error.message); await stop(1); }
