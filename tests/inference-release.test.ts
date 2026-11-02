import test from 'node:test';
import assert from 'node:assert/strict';
import { INFERENCE_RELEASE, RemoteInferenceError,
  assertRemoteInferenceCompatible, assertRemoteModelResult, getLocalApplicationSourceSha256, getLocalOrtRuntimeBuildSha256,
  remoteInferenceHeaders } from '../src/core/inference-release';
import { capability, capabilityResponse, remoteDraftModels, remoteModels, remoteSettings } from './remote-inference-fixtures';


test('contract C-REMOTE-1: keyless remote admission needs neither a local bundle nor local application/runtime build identities', async t => {
  assert.equal(getLocalApplicationSourceSha256(), undefined);
  assert.equal(getLocalOrtRuntimeBuildSha256(), undefined);
  assert.notEqual(capability.e2e.checkpointSha256, INFERENCE_RELEASE.e2e.checkpointSha256);
  const settings = { ...remoteSettings, remoteInferenceApiKey: '' };
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    requests++;
    assert.equal(String(url), 'https://engine.test/v1/e2e/capabilities', 'no model downloads are permitted');
    assert.equal(new Headers(init?.headers).get('X-Babel-Remote-Key'), null);
    assert.equal(new Headers(init?.headers).get('X-Babel-E2E-Release'), INFERENCE_RELEASE.id, 'discovery asks for this release');
    return capabilityResponse();
  });
  const negotiated = await assertRemoteInferenceCompatible(settings);
  assert.equal(requests, 1);
  assert.equal(negotiated.baseUrl, 'https://engine.test');
  assert.equal(negotiated.release, INFERENCE_RELEASE.id);
  assert.equal(negotiated.drafting, true);
  assert.ok(Object.isFrozen(negotiated));
  assert.deepEqual(remoteInferenceHeaders(settings, negotiated), { 'X-Babel-E2E-Release': capability.release });
  assert.doesNotThrow(() => assertRemoteModelResult(remoteModels, negotiated, false));
  assert.doesNotThrow(() => assertRemoteModelResult(remoteDraftModels, negotiated, true));
});

test('a server on another model release (last week’s v4g) is refused before any audio is sent', async t => {
  // A server that ignores the release pin and reports v4g, and one that does not serve this release at all (426).
  for (const response of [() => capabilityResponse({ release: 'local-e2e-tag-v4g-2026-10-27-r1', operations: undefined }),
    () => Response.json({ detail: 'negotiate a served shared E2E release before upload' }, { status: 426 })]) {
    t.mock.method(globalThis, 'fetch', async () => response());
    await assert.rejects(assertRemoteInferenceCompatible(remoteSettings), (error: unknown) =>
      error instanceof RemoteInferenceError && error.reason === 'release' && error.message.includes(INFERENCE_RELEASE.id));
    t.mock.restoreAll();
  }
});

test('drafting is admitted only when the server reports LLM drafting ready', async t => {
  const reports: Array<[Record<string, unknown>, boolean]> = [
    [{}, true],
    [{ operations: undefined }, false],  // a coordinator predating per-operation reports drafts CTC text
    [{ operations: { 'e2e-transcribe': { ready: true, llm: false }, 'e2e-draft': { ready: false, llm: true } } }, false],
    [{ operations: { 'e2e-transcribe': { ready: true, llm: false }, 'e2e-draft': { ready: true, llm: false } } }, false]
  ];
  for (const [changes, drafting] of reports) {
    t.mock.method(globalThis, 'fetch', async () => capabilityResponse(changes));
    assert.equal((await assertRemoteInferenceCompatible(remoteSettings)).drafting, drafting, JSON.stringify(changes));
    t.mock.restoreAll();
  }
  t.mock.method(globalThis, 'fetch', async () => capabilityResponse({ operations: {
    'e2e-transcribe': { ready: false, llm: false }, 'e2e-draft': { ready: true, llm: true } } }));
  await assert.rejects(assertRemoteInferenceCompatible(remoteSettings),
    (error: unknown) => error instanceof RemoteInferenceError && error.reason === 'not-ready');
});

test('remote results must carry the provenance of their operation', async t => {
  t.mock.method(globalThis, 'fetch', async () => capabilityResponse());
  const negotiated = await assertRemoteInferenceCompatible(remoteSettings);
  assert.throws(() => assertRemoteModelResult(remoteModels, negotiated, true), /unexpected result/);
  assert.throws(() => assertRemoteModelResult(remoteDraftModels, negotiated, false), /unexpected result/);
});
