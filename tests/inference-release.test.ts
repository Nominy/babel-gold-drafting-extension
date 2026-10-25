import test from 'node:test';
import assert from 'node:assert/strict';
import { INFERENCE_RELEASE, INFERENCE_HEADERS, assertReleasedGraphs, assertReleasedResources } from '../src/core/inference-release';

test('required release rejects a stale graph before inference', () => {
  const files = Object.entries(INFERENCE_RELEASE.graphs).map(([path, sha256]) => ({ path, sha256 }));
  assert.doesNotThrow(() => assertReleasedGraphs(files));
  assert.throws(() => assertReleasedGraphs(files.slice(1)), /model update is required.*e2e-tag model/);
  assert.throws(() => assertReleasedGraphs(files.map(file => ({ ...file, sha256: '0'.repeat(64) }))), /model update is required/);
});

test('the correct graph cannot authorize a different sidecar, placement, text or morphology resource', () => {
  const files = Object.entries({ ...INFERENCE_RELEASE.graphs, ...INFERENCE_RELEASE.resources }).map(([path, sha256]) => ({ path, sha256 }));
  assertReleasedResources(files);
  for (const path of ['e2e/e2e-tag.json', 'e2e/gpu-placement.json', 'e2e/text-resources.json', 'morphology/words.dawg']) {
    const changed = files.map(file => file.path === path ? { ...file, sha256: '0'.repeat(64) } : file);
    assertReleasedGraphs(changed);
    assert.throws(() => assertReleasedResources(changed), /e2e-tag model resource/);
  }
  assert.equal(INFERENCE_HEADERS['X-Babel-Inference-Release'], INFERENCE_RELEASE.remoteReleaseId);
  assert.notEqual(INFERENCE_RELEASE.remoteReleaseId, INFERENCE_RELEASE.id);
});

test('the release pins one e2e graph and its sidecar through the source identities', () => {
  assert.equal(INFERENCE_RELEASE.bundleSchema, 'babel-e2e-tag-bundle-v1');
  assert.deepEqual(INFERENCE_RELEASE.graphs, { 'e2e/e2e-tag.fp16.onnx': INFERENCE_RELEASE.e2e.graphSha256 });
  assert.equal((INFERENCE_RELEASE.resources as Record<string, string>)['e2e/e2e-tag.json'], INFERENCE_RELEASE.e2e.sidecarSha256);
  assert.ok(INFERENCE_RELEASE.bundleTargetBytes <= 600_000_000);
});
