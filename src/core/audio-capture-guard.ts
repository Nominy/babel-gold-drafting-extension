import type { CapturedAudioTrack, TranscriptJob } from './types';

export type AudioCaptureIssueKind = 'missing' | 'partial';

export interface AudioCaptureIssue {
  kind: AudioCaptureIssueKind;
  expectedSpeakerLanes: number;
  capturedSpeakerLanes: number;
  capturedTracks: number;
}

function normalizeLaneKey(value: string | undefined): string {
  return typeof value === 'string' ? value.trim().toLocaleLowerCase() : '';
}

function getExpectedSpeakerLaneCount(job: TranscriptJob): number {
  // Native lanes count even before they have rows: a silent-in-the-transcript speaker still has audio to draft.
  const speakers = new Set([...(job.speakerLanes ?? []), ...job.rows.map((row) => row.speakerKey)]
    .map(normalizeLaneKey).filter(Boolean));
  return speakers.size || 1;
}

function getCapturedSpeakerLaneCount(tracks: CapturedAudioTrack[]): number {
  const lanes = new Set<string>();
  for (const track of tracks) {
    const lane = normalizeLaneKey(track.speakerKey) || normalizeLaneKey(track.trackLabel);
    if (lane) {
      lanes.add(lane);
    }
  }
  return lanes.size;
}

export function assessAudioCaptureForDrafting(job: TranscriptJob, tracks: CapturedAudioTrack[]): AudioCaptureIssue | null {
  const expectedSpeakerLanes = getExpectedSpeakerLaneCount(job);
  const capturedSpeakerLanes = getCapturedSpeakerLaneCount(tracks);

  if (capturedSpeakerLanes === 0) {
    return {
      kind: 'missing',
      expectedSpeakerLanes,
      capturedSpeakerLanes,
      capturedTracks: tracks.length
    };
  }

  if (capturedSpeakerLanes < expectedSpeakerLanes) {
    return {
      kind: 'partial',
      expectedSpeakerLanes,
      capturedSpeakerLanes,
      capturedTracks: tracks.length
    };
  }

  return null;
}

/** The task's speaker lanes (native lanes, then row lanes) that a Draft did not time because their audio was missing. */
export function untimedSpeakerLanes(job: TranscriptJob, timedLanes: readonly string[]): string[] {
  const timed = new Set(timedLanes.map(normalizeLaneKey));
  const untimed = new Map<string, string>();
  for (const lane of [...(job.speakerLanes ?? []), ...job.rows.map((row) => row.speakerKey)]) {
    const key = normalizeLaneKey(lane);
    if (key && !timed.has(key) && !untimed.has(key)) untimed.set(key, lane.trim());
  }
  return [...untimed.values()];
}
