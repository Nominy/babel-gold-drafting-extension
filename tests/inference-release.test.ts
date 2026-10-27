import test from 'node:test';
import assert from 'node:assert/strict';
import { INFERENCE_RELEASE, INFERENCE_HEADERS, assertReleasedGraphs, assertReleasedResources,
  assertRemoteInferenceCompatible, assertRemoteModelResult, getLocalApplicationSourceSha256, getLocalOrtRuntimeBuildSha256,
  remoteInferenceHeaders } from '../src/core/inference-release';
import { capability, capabilityResponse, remoteModels, remoteSettings } from './remote-inference-fixtures';

test('required release rejects a stale graph before inference', () => {
  const files = Object.entries(INFERENCE_RELEASE.graphs).map(([path, sha256]) => ({ path, sha256 }));
  assert.doesNotThrow(() => assertReleasedGraphs(files));
  assert.throws(() => assertReleasedGraphs(files.slice(1)), /model update is required.*e2e-tag model/);
  assert.throws(() => assertReleasedGraphs(files.map(file => ({ ...file, sha256: '0'.repeat(64) }))), /model update is required/);
});

test('the correct graph cannot authorize a different sidecar, placement, text or morphology resource', () => {
  const files = Object.entries({ ...INFERENCE_RELEASE.graphs, ...INFERENCE_RELEASE.resources }).map(([path, sha256]) => ({ path, sha256 }));
  assertReleasedResources(files);
  for (const path of ['e2e/e2e-tag.json', 'e2e/asr-frontend.json', 'e2e/segmentation.json', 'e2e/verification.json',
    'e2e/lm-verification.json', 'e2e/gpu-placement.json', 'e2e/text-resources.json', 'morphology/words.dawg']) {
    const changed = files.map(file => file.path === path ? { ...file, sha256: '0'.repeat(64) } : file);
    assertReleasedGraphs(changed);
    assert.throws(() => assertReleasedResources(changed), /e2e-tag model resource/);
  }
  assert.equal(INFERENCE_HEADERS['X-Babel-Inference-Release'], INFERENCE_RELEASE.remoteReleaseId);
  assert.notEqual(INFERENCE_RELEASE.remoteReleaseId, INFERENCE_RELEASE.id);
});

test('the shared release pins one acoustic encoder, two learned heads and their exact resources', () => {
  assert.equal(INFERENCE_RELEASE.bundleSchema, 'babel-e2e-tag-bundle-v2');
  assert.deepEqual(Object.keys(INFERENCE_RELEASE.graphs).sort(), ['e2e/e2e-tag.fp16.onnx', 'e2e/edges.onnx', 'e2e/segmentation.onnx']);
  assert.equal(INFERENCE_RELEASE.graphs['e2e/e2e-tag.fp16.onnx'], INFERENCE_RELEASE.e2e.graphSha256);
  const source = INFERENCE_RELEASE.e2e as Record<string, string>, resources = INFERENCE_RELEASE.resources as Record<string, string>;
  for (const [path, key] of [['e2e/e2e-tag.json', 'sidecarSha256'], ['e2e/asr-frontend.json', 'frontendSha256'],
    ['e2e/segmentation.json', 'segmentationSha256'], ['e2e/verification.json', 'verificationSha256']]) {
    assert.match(resources[path], /^[a-f0-9]{64}$/);
    assert.equal(resources[path], source[key]);
  }
  assert.ok(INFERENCE_RELEASE.bundleTargetBytes <= 600_000_000);
});

test('keyless remote admission needs neither a local bundle nor local application/runtime build identities', async t => {
  assert.equal(getLocalApplicationSourceSha256(), undefined);
  assert.equal(getLocalOrtRuntimeBuildSha256(), undefined);
  assert.notEqual(capability.release, INFERENCE_RELEASE.id);
  assert.notEqual(capability.e2e.checkpointSha256, INFERENCE_RELEASE.e2e.checkpointSha256);
  assert.notDeepEqual(capability.graphs, INFERENCE_RELEASE.graphs);
  assert.notDeepEqual(capability.resources, INFERENCE_RELEASE.resources);
  const settings = { ...remoteSettings, remoteInferenceApiKey: '' };
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    requests++;
    assert.equal(String(url), 'https://engine.test/v1/e2e/capabilities', 'no model downloads are permitted');
    assert.equal(new Headers(init?.headers).get('X-Babel-Remote-Key'), null);
    assert.equal(new Headers(init?.headers).get('X-Babel-E2E-Release'), null);
    return capabilityResponse();
  });
  const negotiated = await assertRemoteInferenceCompatible(settings);
  assert.equal(requests, 1);
  assert.equal(negotiated.baseUrl, 'https://engine.test');
  assert.equal(negotiated.release, capability.release);
  assert.ok(Object.isFrozen(negotiated));
  assert.ok(Object.isFrozen(negotiated.e2e));
  assert.ok(Object.isFrozen(negotiated.graphs));
  assert.ok(Object.isFrozen(negotiated.resources));
  assert.deepEqual(remoteInferenceHeaders(settings, negotiated), { 'X-Babel-E2E-Release': capability.release });
  assert.doesNotThrow(() => assertRemoteModelResult(remoteModels, negotiated));
});
