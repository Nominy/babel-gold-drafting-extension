import type { CapturedAudioTrack, TranscriptJob } from './types';

export interface AudioCaptureIssue {
  kind: 'missing' | 'partial';
  expectedSpeakerLanes: number;
  capturedSpeakerLanes: number;
  capturedTracks: number;
}

function normalizeLaneKey(value: string | undefined): string {
  return typeof value === 'string' ? value.trim().toLocaleLowerCase() : '';
}

export function assessAudioCaptureForDrafting(job: TranscriptJob, tracks: CapturedAudioTrack[]): AudioCaptureIssue | null {
  // At least one lane is always expected, so capturing none is always an issue.
  const expectedSpeakerLanes = new Set(job.rows.map((row) => normalizeLaneKey(row.speakerKey)).filter(Boolean)).size || 1;
  const capturedSpeakerLanes = new Set(tracks
    .map((track) => normalizeLaneKey(track.speakerKey) || normalizeLaneKey(track.trackLabel))
    .filter(Boolean)).size;
  if (capturedSpeakerLanes >= expectedSpeakerLanes) {
    return null;
  }
  return {
    kind: capturedSpeakerLanes === 0 ? 'missing' : 'partial',
    expectedSpeakerLanes,
    capturedSpeakerLanes,
    capturedTracks: tracks.length
  };
}
