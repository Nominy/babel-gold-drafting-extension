import test from 'node:test';
import assert from 'node:assert/strict';
import { assessAudioCaptureForDrafting, untimedSpeakerLanes } from '../src/core/audio-capture-guard';
import type { CapturedAudioTrack, TranscriptJob } from '../src/core/types';

const twoSpeakerJob: TranscriptJob = {
  jobId: 'job-1',
  rows: [
    {
      rowId: 'r1',
      speakerKey: 'speaker-1',
      startSeconds: 0,
      endSeconds: 1,
      text: 'one',
      index: 0
    },
    {
      rowId: 'r2',
      speakerKey: 'speaker-2',
      startSeconds: 1,
      endSeconds: 2,
      text: 'two',
      index: 1
    }
  ]
};

function track(overrides: Partial<CapturedAudioTrack>): CapturedAudioTrack {
  return {
    trackId: overrides.trackId || 'audio-1',
    source: overrides.source || 'blob:https://dashboard.babel.audio/audio',
    blob: new Blob([new Uint8Array([1])], { type: 'audio/webm' }),
    mimeType: 'audio/webm',
    ...overrides
  };
}

test('assessAudioCaptureForDrafting flags generic audio tracks as missing speaker-lane audio', () => {
  const issue = assessAudioCaptureForDrafting(twoSpeakerJob, [track({ trackId: 'audio-1' })]);

  assert.deepEqual(issue, {
    kind: 'missing',
    expectedSpeakerLanes: 2,
    capturedSpeakerLanes: 0,
    capturedTracks: 1
  });
});

test('assessAudioCaptureForDrafting flags partial capture when one speaker lane is missing', () => {
  const issue = assessAudioCaptureForDrafting(twoSpeakerJob, [
    track({ trackId: 'speaker-1', speakerKey: 'speaker-1', trackLabel: 'Speaker 1' })
  ]);

  assert.deepEqual(issue, {
    kind: 'partial',
    expectedSpeakerLanes: 2,
    capturedSpeakerLanes: 1,
    capturedTracks: 1
  });
});

test('assessAudioCaptureForDrafting accepts one lane per transcript speaker', () => {
  const issue = assessAudioCaptureForDrafting(twoSpeakerJob, [
    track({ trackId: 'speaker-1', speakerKey: 'speaker-1', trackLabel: 'Speaker 1' }),
    track({ trackId: 'speaker-2', speakerKey: 'speaker-2', trackLabel: 'Speaker 2' })
  ]);

  assert.equal(issue, null);
});

test('assessAudioCaptureForDrafting counts a native speaker lane that has no transcript rows yet', () => {
  const job: TranscriptJob = { ...twoSpeakerJob, speakerLanes: ['speaker-1', 'speaker-2', 'speaker-3'] };
  const issue = assessAudioCaptureForDrafting(job, [
    track({ trackId: 'speaker-1', speakerKey: 'speaker-1' }),
    track({ trackId: 'speaker-2', speakerKey: 'speaker-2' })
  ]);
  assert.deepEqual(issue, { kind: 'partial', expectedSpeakerLanes: 3, capturedSpeakerLanes: 2, capturedTracks: 2 });
});

test('untimedSpeakerLanes names native and row lanes a Draft did not time', () => {
  const job: TranscriptJob = { ...twoSpeakerJob, speakerLanes: ['speaker-1', 'speaker-2', 'speaker-3'] };
  assert.deepEqual(untimedSpeakerLanes(job, ['speaker-1', 'speaker-2']), ['speaker-3']);
  assert.deepEqual(untimedSpeakerLanes(job, ['Speaker-1', 'speaker-2', 'speaker-3']), []);
  assert.deepEqual(untimedSpeakerLanes(twoSpeakerJob, ['speaker-2']), ['speaker-1']);
});
