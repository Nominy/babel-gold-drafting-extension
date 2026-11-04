import test from 'node:test';
import assert from 'node:assert/strict';
import * as ort from '@nominy/babel-ort-webgpu/runtime';
import { localInference } from '../src/core/inference-host';
import type { PlacementGraph } from '@nominy/babel-ort-webgpu/placement';

const runtime = localInference.testing;

const graph: PlacementGraph = { path: 'fixture-audit.onnx', sha256: 'a'.repeat(64), nodes: [{ name: 'projection', opType: 'MatMul', placement: 'gpu', reason: 'Fixture neural projection',
  inputs: [{ name: 'x', dtype: 'float16', ancestry: 'neural-data' }], outputs: [{ name: 'y', dtype: 'float16', ancestry: 'neural-data' }] }] };
const evidence = { version: 1 as const, inputsMetadata: [], outputsMetadata: [], kernelId: 1, kernelName: 'projection', kernelType: 'MatMul', programName: 'projection/shader', startTime: 1, endTime: 2 };

test('every session run proves actual GPU dispatches, including subsequent shapes, and restores the observer', async () => {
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
    assert.equal(runs, 3); assert.equal(profiled, 3); assert.equal(drains, 3);
    assert.equal(ort.env.webgpu.profiling.mode, 'off'); assert.equal(ort.env.webgpu.profiling.ondata, undefined);
    await makeSession().run({});
    assert.equal(profiled, 4); assert.equal(drains, 4);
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
    invalid = true;
    await assert.rejects(session.run({}), /Invalid GPU dispatch evidence/);
    assert.equal(runs, 3); assert.equal(disposed, 2, 'a later shape cannot reuse the earlier successful proof');
  } finally { ort.env.webgpu.profiling = previous; }
});

test('runtime resource paths remain safe without a release pin registration', () => {
  assert.equal(runtime.requireSafeRuntimePath('e2e/new-model.onnx'), 'e2e/new-model.onnx');
  for (const path of ['../model.onnx', 'e2e/../model.onnx', '/model.onnx', 'https://host/model.onnx']) {
    assert.throws(() => runtime.requireSafeRuntimePath(path), /Unsafe Local runtime resource path/);
  }
});

test('decoder parsing ignores model hash metadata but preserves search and LM geometry', () => {
  const search = { semiring: 'max', beam: 8, topk: 4, prune: 5, alpha: 0.5, beta: 1 };
  const decoder = { schema: 'babel-e2e-tag-decoder-v1', sidecarSha256: 'outdated',
    lm: { path: 'e2e/e2e-lm.json', schema: 'babel-e2e-trigram-kn-v1', sha256: 'outdated' }, search };
  assert.deepEqual(runtime.decoderSearchParams(decoder), search);
  assert.deepEqual(runtime.decoderSearchParams({ ...decoder, sidecarSha256: undefined,
    lm: { ...decoder.lm, sha256: undefined } }), search);
  assert.throws(() => runtime.decoderSearchParams({ ...decoder, search: { ...search, beam: 0 } }), /search parameters/);
  assert.throws(() => runtime.decoderSearchParams({ ...decoder, lm: { ...decoder.lm, path: '../other.json' } }), /LM path/);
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
