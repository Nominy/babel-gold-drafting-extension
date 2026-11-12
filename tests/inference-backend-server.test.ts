import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { build } from 'esbuild';
import { LearnedSegmentationLaneLimitError, SpeakerLaneLimitError } from '@nominy/babel-inference-core/lane-errors';

const root = path.resolve(import.meta.dirname, '..');

/** Stands in for the dedicated Chromium worker: initializes the shared E2E protocol, records every inference request and
 * answers it with an empty timing/draft of the declared lanes. */
const FAKE_WORKER = `
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const release = JSON.parse(readFileSync(new URL('./model-release.json', import.meta.url), 'utf8'));
for await (const line of createInterface({ input: process.stdin })) {
  const command = JSON.parse(line);
  if (command.operation === 'prepareE2E') {
    process.stdout.write(JSON.stringify({ id: command.id, result: { ready: true, protocol: 'babel-shared-e2e-webgpu-v1',
      release: release.id, provider: 'webgpu', neuralCpuFallback: false, audio: 'original', llm: false } }) + '\\n');
  } else {
    appendFileSync(new URL('./inference-requests.log', import.meta.url), JSON.stringify({ operation: command.operation, payload: command.payload }) + '\\n');
    const models = { release: release.id, execution: { provider: 'webgpu', observedNeuralCpuFallback: false }, e2e: { audio: 'original', llm: false } };
    const result = command.operation === 'transcribe'
      ? { taskId: command.payload.taskId, tracks: command.payload.tracks.map(track => ({ lane: track.lane, tokens: [], segments: [] })), summary: {}, models }
      : { rows: [], summary: {}, models };
    process.stdout.write(JSON.stringify({ id: command.id, result }) + '\\n');
  }
}
`;

async function freePort(): Promise<number> {
  const server = createServer(), listening = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', () => listening.resolve());
  await listening.promise;
  const { port } = server.address() as { port: number };
  server.close(() => closed.resolve());
  await closed.promise;
  return port;
}

function wav(): Blob {
  const data = new Uint8Array(320), bytes = new Uint8Array(44 + data.length), view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode('RIFF'), 0); view.setUint32(4, 36 + data.length, true);
  bytes.set(new TextEncoder().encode('WAVEfmt '), 8); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
  view.setUint16(22, 1, true); view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true);
  view.setUint16(34, 16, true); bytes.set(new TextEncoder().encode('data'), 36); view.setUint32(40, data.length, true);
  return new Blob([bytes], { type: 'audio/wav' });
}

test('the Remote GPU server times 3+ lanes only with a multiPeer mode, else 422 with the refusal message before any GPU work', { timeout: 60_000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'babel-backend-server-'));
  // One cleanup, in order: the server must have exited before its run directory is removed.
  let stopServer = async (): Promise<void> => undefined;
  t.after(async () => { await stopServer(); await rm(directory, { recursive: true, force: true }); });
  await build({ entryPoints: [path.join(root, 'scripts/inference-backend-server.mjs')], outfile: path.join(directory, 'server.mjs'),
    bundle: true, platform: 'node', format: 'esm', target: 'node20', logLevel: 'silent' });
  await copyFile(path.join(root, 'model-release.json'), path.join(directory, 'model-release.json'));
  await writeFile(path.join(directory, 'worker.mjs'), FAKE_WORKER);
  const { id: releaseId } = JSON.parse(await readFile(path.join(root, 'model-release.json'), 'utf8')) as { id: string };
  const port = await freePort();
  const server = spawn(process.execPath, [path.join(directory, 'server.mjs')], { stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, BABEL_INFERENCE_PROFILE: path.join(directory, 'profile'), BABEL_E2E_PORT: String(port),
      BABEL_E2E_RUN_DIR: path.join(directory, 'run'), BABEL_E2E_REMOTE_KEY: '' } });
  const exited = Promise.withResolvers<void>();
  server.once('exit', () => exited.resolve());
  stopServer = async () => { if (server.exitCode === null) server.kill('SIGTERM'); await exited.promise; };
  const ready = Promise.withResolvers<void>();
  createInterface({ input: server.stdout! }).on('line', line => {
    try { if (JSON.parse(line).type === 'ready') ready.resolve(); } catch { /* not an event line */ }
  });
  server.once('exit', code => ready.reject(new Error(`server exited (${code}) before ready`)));
  await ready.promise;

  const upload = async (count: number, multiPeer?: string, request = '') => {
    const form = new FormData();
    form.set('payload', JSON.stringify({ taskId: 'task-3', tracks: Array.from({ length: count }, (_, index) =>
      ({ lane: `recording-${index + 1}`, fieldName: `audio:${index + 1}` })), ...(multiPeer ? { multiPeer } : {}) }));
    for (let index = 1; index <= count; index++) form.append(`audio:${index}`, wav(), `${index}.wav`);
    const response = await fetch(`http://127.0.0.1:${port}/v1/e2e/transcribe`, { method: 'POST', body: form, headers: {
      'X-Babel-E2E-Release': releaseId, Authorization: `Bearer ${'a'.repeat(43)}`, 'X-Babel-Request-Id': `request-${count}-${multiPeer ?? 'none'}${request}` } });
    return { status: response.status, body: await response.json() as { detail?: string } };
  };
  assert.deepEqual(await upload(3), { status: 422, body: { detail: new LearnedSegmentationLaneLimitError(3).message } });
  assert.deepEqual(await upload(3, 'nearest'), { status: 422, body: { detail: new LearnedSegmentationLaneLimitError(3).message } });
  assert.deepEqual(await upload(9, 'silent'), { status: 422, body: { detail: new SpeakerLaneLimitError(9).message } });
  assert.ok(!(await readdir(directory)).includes('inference-requests.log'), 'no lane-limit refusal reaches the GPU worker');
  // With a valid mode, 3 lanes reach the runtime carrying it; 2 lanes never carry one. The timing cache is keyed on the
  // 3+ lane rule: silent→silent answers from the cached timing, silent→loudest times again.
  for (const [mode, request] of [['silent', 'a'], ['silent', 'b'], ['loudest', 'c']]) {
    assert.equal((await upload(3, mode, request)).status, 200);
  }
  assert.equal((await upload(2, 'loudest')).status, 200);
  const requests = (await readFile(path.join(directory, 'inference-requests.log'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    .filter(({ operation }) => operation === 'transcribe');
  assert.deepEqual(requests.map(({ payload }) => [payload.tracks.length, payload.multiPeer]), [[3, 'silent'], [3, 'loudest'], [2, undefined]]);
});
