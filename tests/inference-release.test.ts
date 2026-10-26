import test from 'node:test';
import assert from 'node:assert/strict';
import { INFERENCE_RELEASE, INFERENCE_HEADERS, assertReleasedGraphs, assertReleasedResources } from '../src/core/inference-release';
import { hydratePunctuatedTiming, isLocalTimingCurrent, LocalTimingUnavailableError, getLocalOrtRuntimeBuildSha256 } from '../src/core/local-model-runtime';
import { prepareEnsembleLane, renderEnsembleLane, type EnsembleTextResources } from '../src/core/local-ensemble-text';
import { encodeEnsembleAnswers } from '../src/core/local-ensemble-snapshot';
import type { L0TimingResponse } from '../src/core/types';

// Explicit unit-test backend identity, not a production runtime receipt.
const TEST_RUNTIME_BUILD_SHA256 = '5'.repeat(64);
const TEST_BUNDLE_IDENTITY = 'declared-unit-model-bundle';
Object.assign(globalThis, { __BABEL_ORT_RUNTIME_BUILD_SHA256__: TEST_RUNTIME_BUILD_SHA256 });

test('required release rejects a stale graph before inference', () => {
  const files = Object.entries(INFERENCE_RELEASE.graphs).map(([path, sha256]) => ({ path, sha256 }));
  assert.doesNotThrow(() => assertReleasedGraphs(files));
  assert.throws(() => assertReleasedGraphs(files.slice(1)), /model update is required/);
  assert.throws(() => assertReleasedGraphs(files.map(file => ({ ...file, sha256: '0'.repeat(64) }))), /model update is required/);
});

test('correct neural graphs cannot authorize a different policy, tokenizer or morphology resource', () => {
  const files = Object.entries({ ...INFERENCE_RELEASE.graphs, ...INFERENCE_RELEASE.resources }).map(([path, sha256]) => ({ path, sha256 }));
  assertReleasedResources(files);
  for (const path of ['ensemble/gpu-placement.json', 'ensemble/tokenizer.json', 'ensemble/morphology.zip']) {
    const changed = files.map(file => file.path === path ? { ...file, sha256: '0'.repeat(64) } : file);
    assertReleasedGraphs(changed);
    assert.throws(() => assertReleasedResources(changed), Error);
  }
  assert.equal(INFERENCE_HEADERS['X-Babel-Inference-Release'], INFERENCE_RELEASE.remoteReleaseId);
  assert.notEqual(INFERENCE_RELEASE.remoteReleaseId, INFERENCE_RELEASE.id);
});

test('another worker restores complete decisions only under the same executing backend', async () => {
  const source = { id: 'segment', lane: 'speaker-1', startSeconds: 0, endSeconds: 1, text: 'Ну, да?' };
  const surface = (casing: number[]) => ({ case: casing, yo: [1, 0], qopen: [1, 0], qclose: [1, 0], cont: [1, 0] });
  const timing: L0TimingResponse = { taskId: 'portable-labels', summary: {},
    models: { release: INFERENCE_RELEASE.id, execution: { bundleIdentity: TEST_BUNDLE_IDENTITY, runtimeBuildSha256: TEST_RUNTIME_BUILD_SHA256 } }, tracks: [{
    lane: 'speaker-1', pcmSha256: 'a'.repeat(64), sampleRate: 16000, punctuationLabels: [1, 3],
    tokens: [{ id: '1', text: 'ну', startSeconds: 0, endSeconds: 0.3 }, { id: '2', text: 'да', startSeconds: 0.4, endSeconds: 0.8 }],
    segments: [{ id: 'segment', startSeconds: 0, endSeconds: 1, startSample: 0, endSample: 16000, sampleRate: 16000 }],
    ensemble: { releaseId: INFERENCE_RELEASE.id, bundleIdentity: TEST_BUNDLE_IDENTITY, runtimeBuildSha256: TEST_RUNTIME_BUILD_SHA256,
      originalSha256: 'b'.repeat(64), originalSampleRate: 16000, originalSampleCount: 16000,
      sourceRows: [source], rows: [{ ...source, text: 'НУ, [смешок] да?' }], eventTexts: ['ну [смешок] да'],
      answers: encodeEnsembleAnswers({ punct: [[0, 1, 0, 0, 0, 0, 0, 0], [0, 0, 0, 1, 0, 0, 0, 0]],
        number: [], aux: [surface([0, 0, 1]), surface([1, 0, 0])] }) }
  }] };
  const snapshot = structuredClone(timing);
  const lane = hydratePunctuatedTiming(timing).get('speaker-1')!;
  const resources: EnsembleTextResources = { schema: 'babel-local-ensemble-resources-v1', numeralValues: {}, casefold: {},
    morphology: { lookup: () => ({ lemma: '', yoForms: [], dateWord: false }) } };
  const saved = lane.ensemble!;
  const rendered = renderEnsembleLane(prepareEnsembleLane(saved.snapshot.sourceRows, resources), saved.answers,
    saved.snapshot.eventTexts, resources, null, { mode: 'model', number: 0.7, case: 0.7, structuralCase: true, tags: 'replace-laughter' });
  assert.equal(rendered[0].text, 'НУ, [смешок] да?');
  assert.deepEqual(timing, snapshot);
  assert.throws(() => hydratePunctuatedTiming({ ...timing, models: { release: 'old' } }), LocalTimingUnavailableError);
  assert.throws(() => hydratePunctuatedTiming({ ...timing, tracks: [{ ...timing.tracks[0], punctuationLabels: [2] }] }), LocalTimingUnavailableError);
  assert.throws(() => hydratePunctuatedTiming({ ...timing, tracks: [{ ...timing.tracks[0], punctuationLabels: [1, 7] }] }), LocalTimingUnavailableError);
  assert.throws(() => hydratePunctuatedTiming({ ...timing, tracks: [{ ...timing.tracks[0], ensemble: undefined }] }), LocalTimingUnavailableError);
  const different = structuredClone(timing);
  different.models.execution = { runtimeBuildSha256: '6'.repeat(64) };
  assert.throws(() => hydratePunctuatedTiming(different), LocalTimingUnavailableError);
  assert.equal(await isLocalTimingCurrent(different), false, 'stale backend rejects before storage/model loading');
  const changedTrack = structuredClone(timing);
  changedTrack.tracks[0].ensemble!.runtimeBuildSha256 = '6'.repeat(64);
  assert.throws(() => hydratePunctuatedTiming(changedTrack), LocalTimingUnavailableError);
  assert.equal(await isLocalTimingCurrent(changedTrack), false);
  const changedBundle = structuredClone(timing);
  changedBundle.tracks[0].ensemble!.bundleIdentity = 'different-unit-model-bundle';
  assert.throws(() => hydratePunctuatedTiming(changedBundle), LocalTimingUnavailableError);
  assert.equal(await isLocalTimingCurrent(changedBundle), false);
  const missingBackend = structuredClone(timing);
  Reflect.deleteProperty(missingBackend.tracks[0].ensemble!, 'runtimeBuildSha256');
  assert.throws(() => hydratePunctuatedTiming(missingBackend), LocalTimingUnavailableError);
  assert.equal(await isLocalTimingCurrent(missingBackend), false);
  Object.assign(globalThis, { __BABEL_ORT_RUNTIME_BUILD_SHA256__: undefined });
  try {
    assert.equal(getLocalOrtRuntimeBuildSha256(), undefined);
    assert.throws(() => hydratePunctuatedTiming(timing), LocalTimingUnavailableError);
    assert.equal(await isLocalTimingCurrent(timing), false);
  } finally { Object.assign(globalThis, { __BABEL_ORT_RUNTIME_BUILD_SHA256__: TEST_RUNTIME_BUILD_SHA256 }); }
});
