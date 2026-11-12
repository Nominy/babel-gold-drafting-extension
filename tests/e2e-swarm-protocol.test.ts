import test from 'node:test';
import assert from 'node:assert/strict';
import { E2E_SWARM_TIMING_MODEL, parseE2ESwarmLease } from '../src/core/e2e-swarm-protocol';

function transcribeLease(fields: string[], multiPeer: unknown = fields.length > 2 ? 'silent' : undefined) {
  const jobId = 'job-1';
  return {
    jobId, leaseToken: 'lease', operation: 'e2e-transcribe',
    payload: { taskId: 'task', e2eModel: E2E_SWARM_TIMING_MODEL, tracks: fields.map((fieldName, index) =>
      ({ lane: `recording-${index + 1}`, fieldName, sourceSha256: 'a'.repeat(64), bytes: 1024 })),
      ...(multiPeer === undefined ? {} : { multiPeer }) },
    audio: fields.map(fieldName => ({ fieldName, url: `/v1/jobs/${jobId}/audio/${encodeURIComponent(fieldName)}` }))
  };
}

test('timing leases carry one to eight speaker lanes under audio:1 … audio:N', () => {
  const lanes = (count: number) => Array.from({ length: count }, (_, index) => `audio:${index + 1}`);
  assert.equal(parseE2ESwarmLease(transcribeLease(lanes(1))).payload.tracks.length, 1);
  assert.deepEqual(parseE2ESwarmLease(transcribeLease(lanes(3))).payload.tracks.map(track => track.fieldName),
    ['audio:1', 'audio:2', 'audio:3']);
  assert.equal(parseE2ESwarmLease(transcribeLease(lanes(8))).payload.tracks.length, 8);
  assert.throws(() => parseE2ESwarmLease(transcribeLease(lanes(9))), /Invalid or incompatible shared E2E lease/);
  for (const field of ['audio:0', 'audio:9', 'audio:01', 'speaker:1']) {
    assert.throws(() => parseE2ESwarmLease(transcribeLease(['audio:1', field])), /Invalid or incompatible shared E2E lease/);
  }
  assert.throws(() => parseE2ESwarmLease(transcribeLease(['audio:2', 'audio:2'])), /Invalid or incompatible shared E2E lease/);
});

test('3+ lane leases carry the owner’s multiPeer rule; one or two lanes never do', () => {
  const lanes = (count: number) => Array.from({ length: count }, (_, index) => `audio:${index + 1}`);
  for (const mode of ['silent', 'loudest']) assert.equal(parseE2ESwarmLease(transcribeLease(lanes(3), mode)).payload.multiPeer, mode);
  const missing = transcribeLease(lanes(3));
  delete (missing.payload as { multiPeer?: unknown }).multiPeer;
  for (const lease of [missing, transcribeLease(lanes(3), null), transcribeLease(lanes(3), 'nearest')]) {
    assert.throws(() => parseE2ESwarmLease(lease), /Invalid or incompatible shared E2E lease/);
  }
  assert.throws(() => parseE2ESwarmLease(transcribeLease(lanes(2), 'silent')), /Invalid or incompatible shared E2E lease/);
});
