import test from 'node:test';
import assert from 'node:assert/strict';
import { INFERENCE_RELEASE,
  assertRemoteInferenceCompatible, assertRemoteModelResult, getLocalApplicationSourceSha256, getLocalOrtRuntimeBuildSha256,
  remoteInferenceHeaders } from '../src/core/inference-release';
import { capability, capabilityResponse, remoteModels, remoteSettings } from './remote-inference-fixtures';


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
  assert.deepEqual(remoteInferenceHeaders(settings, negotiated), { 'X-Babel-E2E-Release': capability.release });
  assert.doesNotThrow(() => assertRemoteModelResult(remoteModels, negotiated));
});
