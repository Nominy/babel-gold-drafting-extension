import test from 'node:test';
import assert from 'node:assert/strict';
import * as ort from 'onnxruntime-web/webgpu';
import { __localModelRuntimeTesting as runtime } from '../src/core/local-model-runtime';
import type { PlacementGraph } from '../src/core/local-gpu-placement';
import { INFERENCE_RELEASE } from '../src/core/inference-release';

const graph: PlacementGraph = { path: 'fixture-audit.onnx', sha256: 'a'.repeat(64), nodes: [{ name: 'projection', opType: 'MatMul', placement: 'gpu', reason: 'Fixture neural projection',
  inputs: [{ name: 'x', dtype: 'float16', ancestry: 'neural-data' }], outputs: [{ name: 'y', dtype: 'float16', ancestry: 'neural-data' }] }] };
const evidence = { version: 1 as const, inputsMetadata: [], outputsMetadata: [], kernelId: 1, kernelName: 'projection', kernelType: 'MatMul', programName: 'projection/shader', startTime: 1, endTime: 2 };

test('each session proves only its first run, detaches profiling and skips extra drains thereafter', async () => {
  const previous = ort.env.webgpu.profiling;
  ort.env.webgpu.profiling = { mode: 'off' };
  let drains = 0, profiled = 0, runs = 0;
  const device = { queue: { onSubmittedWorkDone: async () => { drains++; } } } as never;
  const makeSession = () => runtime.auditSession({ run: async () => {
    runs++;
    if (ort.env.webgpu.profiling.mode === 'default') { profiled++; assert.ok(ort.env.webgpu.profiling.ondata); ort.env.webgpu.profiling.ondata!(evidence); }
    else assert.equal(ort.env.webgpu.profiling.ondata, undefined);
    return {};
  } } as unknown as ort.InferenceSession, graph, device);
  try {
    const first = makeSession();
    await first.run({}); await first.run({}); await first.run({});
    assert.equal(runs, 3); assert.equal(profiled, 1); assert.equal(drains, 1);
    assert.equal(ort.env.webgpu.profiling.mode, 'off'); assert.equal(ort.env.webgpu.profiling.ondata, undefined);
    await makeSession().run({});
    assert.equal(profiled, 2); assert.equal(drains, 2);
  } finally { ort.env.webgpu.profiling = previous; }
});

test('a failed proof is never cached and rejected outputs are disposed before retry', async () => {
  const previous = ort.env.webgpu.profiling;
  ort.env.webgpu.profiling = { mode: 'off' };
  let invalid = true, disposed = 0, runs = 0;
  const session = runtime.auditSession({ run: async () => {
    runs++;
    ort.env.webgpu.profiling.ondata!({ ...evidence, kernelType: invalid ? 'Add' : 'MatMul' });
    return { y: { dispose: () => { disposed++; } } };
  } } as unknown as ort.InferenceSession, graph, { queue: { onSubmittedWorkDone: async () => undefined } } as never);
  try {
    await assert.rejects(session.run({}), /Invalid GPU dispatch evidence/);
    assert.equal(disposed, 1); assert.equal(ort.env.webgpu.profiling.mode, 'off');
    invalid = false;
    await session.run({});
    assert.equal(runs, 2); assert.equal(ort.env.webgpu.profiling.ondata, undefined);
  } finally { ort.env.webgpu.profiling = previous; }
});

test('immutable model files share concurrent verification and retry a failed verification', async () => {
  let verified = 0;
  const bytes = Uint8Array.of(1, 2, 3).buffer;
  const verify = async () => { verified++; };
  await Promise.all([runtime.verifyModelFile('fixture-once', bytes, verify), runtime.verifyModelFile('fixture-once', bytes, verify)]);
  await runtime.verifyModelFile('fixture-once', bytes, verify);
  assert.equal(verified, 1);
  await assert.rejects(runtime.verifyModelFile('fixture-retry', bytes, async () => { throw new Error('bad bytes'); }), /bad bytes/);
  await runtime.verifyModelFile('fixture-retry', bytes, verify);
  assert.equal(verified, 2);
});

test('fresh nonresident bytes at the same path are rehashed and corruption is rejected', async () => {
  const path = 'fixture-nonresident-external.data';
  const original = new ArrayBuffer(32 * 1024 * 1024 + 1);
  const expected = new Uint8Array(await crypto.subtle.digest('SHA-256', original));
  let checks = 0;
  const verify = async (bytes: ArrayBuffer): Promise<void> => {
    checks++;
    const actual = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    if (actual.some((byte, index) => byte !== expected[index])) throw new Error('release-pinned SHA-256 mismatch');
  };
  await runtime.verifyModelFile(path, original, () => verify(original));
  await runtime.verifyModelFile(path, original, () => verify(original));
  assert.equal(checks, 1, 'the exact verified buffer may reuse its proof');
  const refreshed = original.slice(0);
  new Uint8Array(refreshed)[refreshed.byteLength - 1] = 1;
  await assert.rejects(runtime.verifyModelFile(path, refreshed, () => verify(refreshed)), /SHA-256 mismatch/);
  assert.equal(checks, 2, 'a new same-path storage buffer must not inherit a path-only proof');
});

test('materializing our retained verified Blob reuses proof without trusting a fresh storage read', async () => {
  const path = Object.keys(INFERENCE_RELEASE.graphs)[0], source = Uint8Array.of(1, 2, 3);
  await runtime.verifyModelFile(path, source.buffer, async () => undefined);
  source[0] = 99;
  const restored = await runtime.cachedArrayBuffer(path);
  assert.deepEqual(Array.from(new Uint8Array(restored)), [1, 2, 3]);
  await runtime.verifyModelFile(path, restored, async () => { throw new Error('immutable Blob was unnecessarily rehashed'); });
  await assert.rejects(runtime.verifyModelFile(path, Uint8Array.of(99, 2, 3).buffer,
    async () => { throw new Error('fresh materialization must be verified'); }), /fresh materialization must be verified/);
});

test('feature lookahead prepares only one next chunk and cancels unconsumed work on close', async () => {
  const chunks = [new Float32Array(320), new Float32Array(480), new Float32Array(640)];
  const prepared: number[] = [];
  let cancelled = 0;
  const features = runtime.prepareAsrChunks(chunks, async samples => {
    prepared.push(samples.length);
    return { data: Uint16Array.of(samples.length), frames: samples.length };
  }, () => { cancelled++; });
  const first = await features.next();
  assert.equal(first.done, false); assert.deepEqual(prepared, [320, 480]);
  await features.next();
  assert.deepEqual(prepared, [320, 480, 640]);
  await features.return();
  assert.equal(cancelled, 1);
});

test('fully consumed feature lookahead preserves order without cancellation', async () => {
  let cancelled = 0;
  const values: number[] = [];
  for await (const features of runtime.prepareAsrChunks([Float32Array.of(1), Float32Array.of(2)], async samples => ({ data: Uint16Array.of(samples[0]), frames: 1 }), () => { cancelled++; })) values.push(features.data[0]);
  assert.deepEqual(values, [1, 2]); assert.equal(cancelled, 0);
});

test('compact residency uses bundle bytes and explicit activation bounds, never adapter buffer limits', () => {
  const compact = { runtime: { max_batch_activation_bytes: 512 * 1024 ** 2 } };
  assert.equal(runtime.localSessionResidency(900 * 1024 ** 2, compact).mode, 'retained');
  assert.equal(runtime.localSessionResidency(900 * 1024 ** 2, {}).mode, 'staged');
  assert.equal(runtime.localSessionResidency(5_636_694_617, compact).mode, 'staged');
  assert.equal(runtime.localSessionResidency(1100 * 1024 ** 2, compact).mode, 'staged');
  assert.equal(runtime.localSessionResidency(900 * 1024 ** 2, { ...compact, runtime: { max_batch_activation_bytes: 1536 * 1024 ** 2 } }).mode, 'staged');
  assert.equal(runtime.localSessionResidency(1_000_000_001, compact).mode, 'staged');
});

test('resident graph sessions share creation, survive task boundaries and release on eviction', async () => {
  let created = 0, released = 0;
  const create = async () => { created++; return { release: async () => { released++; } } as unknown as ort.InferenceSession; };
  try {
    const first = runtime.getResidentEnsembleSession('fixture-resident', create);
    assert.equal(runtime.getResidentEnsembleSession('fixture-resident', create), first);
    await first;
    assert.equal(await runtime.getResidentEnsembleSession('fixture-resident', create), await first);
    assert.equal(created, 1); assert.equal(released, 0);
    await runtime.releaseResidentEnsembleSessions();
    assert.equal(released, 1);
    await runtime.getResidentEnsembleSession('fixture-resident', create);
    assert.equal(created, 2);
    await assert.rejects(runtime.getResidentEnsembleSession('fixture-resident-retry', async () => { throw new Error('allocation failed'); }), /allocation failed/);
    await runtime.getResidentEnsembleSession('fixture-resident-retry', create);
    assert.equal(created, 3);
  } finally { await runtime.releaseResidentEnsembleSessions(); }
  assert.equal(released, 3);
});

test('a creation rejected after eviction does not untrack the replacement resident session', async () => {
  let created = 0, released = 0;
  const evicted = Promise.withResolvers<ort.InferenceSession>();
  const create = async () => { created++; return { release: async () => { released++; } } as unknown as ort.InferenceSession; };
  try {
    const stale = runtime.getResidentEnsembleSession('fixture-stale-creation', () => evicted.promise);
    const eviction = runtime.releaseResidentEnsembleSessions();
    const replacement = runtime.getResidentEnsembleSession('fixture-stale-creation', create);
    evicted.reject(new Error('device lost during creation'));
    await assert.rejects(stale, /device lost/);
    await assert.rejects(eviction, /device lost/);
    assert.equal(runtime.getResidentEnsembleSession('fixture-stale-creation', create), replacement);
    await replacement;
    assert.equal(created, 1);
  } finally { await runtime.releaseResidentEnsembleSessions(); }
  assert.equal(released, 1, 'eviction releases the tracked replacement');
});

test('a failed sibling session or validation releases every GPU session already created', async () => {
  let released = 0;
  const session = () => Promise.resolve({ release: async () => { released++; } } as unknown as ort.InferenceSession);
  const failedAllocation = Promise.reject(new Error('GPU allocation failed'));
  failedAllocation.catch(() => undefined);
  const pair = [session(), failedAllocation];
  await assert.rejects(runtime.releaseSessionsOnFailure(pair, async () => Promise.all(pair)), /GPU allocation failed/);
  assert.equal(released, 1);

  const created = [session(), session()];
  await assert.rejects(runtime.releaseSessionsOnFailure(created, async () => {
    await Promise.all(created);
    throw new Error('C-denoise tokenizer/base classifier label order differs.');
  }), /label order differs/);
  assert.equal(released, 3);

  const kept = [session()];
  assert.equal(await runtime.releaseSessionsOnFailure(kept, async () => 'ready'), 'ready');
  assert.equal(released, 3);
});
