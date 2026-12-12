// Edit analytics of development builds: what the annotator changes in the transcript, sent to a collector on this
// machine (never in store builds: the content side registers only when IS_PRIVATE_VALIDATION_BUILD).
import type { TranscriptRow } from './types';

export const EDIT_ANALYTICS_MESSAGE_TYPE = 'babel-gold-drafting:edit-analytics';
/** Loopback collector (babel_experiment_runs/edit-analytics/server.mjs). */
export const EDIT_ANALYTICS_URL = 'http://127.0.0.1:8797/events';
/** Isolated -> MAIN: detail = request id; MAIN -> isolated: detail = JSON { requestId, seconds, playing, rate }. */
export const EDIT_ANALYTICS_PLAYBACK_REQUEST_EVENT = 'babel-gold-drafting:edit-analytics-playback-request';
export const EDIT_ANALYTICS_PLAYBACK_RESPONSE_EVENT = 'babel-gold-drafting:edit-analytics-playback-response';

export type EditAnalyticsRow = Pick<TranscriptRow, 'rowId' | 'speakerKey' | 'startSeconds' | 'endSeconds' | 'text'>;

export type EditAnalyticsChange =
  | { kind: 'row-text'; rowId: string; speakerKey: string; startSeconds: number | null; endSeconds: number | null; before: string; after: string }
  | { kind: 'row-times'; rowId: string; speakerKey: string; text: string;
      before: [number | null, number | null]; after: [number | null, number | null] }
  | { kind: 'row-added'; row: EditAnalyticsRow }
  | { kind: 'row-removed'; row: EditAnalyticsRow };

export interface EditAnalyticsMessage { type: typeof EDIT_ANALYTICS_MESSAGE_TYPE; events: readonly Record<string, unknown>[] }

export function isEditAnalyticsMessage(value: unknown): value is EditAnalyticsMessage {
  const message = value as Partial<EditAnalyticsMessage> | null;
  return Boolean(message) && typeof message === 'object' && message!.type === EDIT_ANALYTICS_MESSAGE_TYPE && Array.isArray(message!.events);
}

const slim = ({ rowId, speakerKey, startSeconds, endSeconds, text }: EditAnalyticsRow): EditAnalyticsRow =>
  ({ rowId, speakerKey, startSeconds, endSeconds, text });

/** What changed between two captures of one task's rows: text, times, rows that appeared and rows that went away
 * (a split or merge shows as removed + added rows with the same speaker and adjoining times). */
export function diffTranscriptRows(before: readonly EditAnalyticsRow[], after: readonly EditAnalyticsRow[]): EditAnalyticsChange[] {
  const previous = new Map(before.map(row => [row.rowId, row])), changes: EditAnalyticsChange[] = [];
  const current = new Set<string>();
  for (const row of after) {
    current.add(row.rowId);
    const old = previous.get(row.rowId);
    if (!old) { changes.push({ kind: 'row-added', row: slim(row) }); continue; }
    if (old.text !== row.text) {
      changes.push({ kind: 'row-text', rowId: row.rowId, speakerKey: row.speakerKey, startSeconds: row.startSeconds, endSeconds: row.endSeconds,
        before: old.text, after: row.text });
    }
    if (old.startSeconds !== row.startSeconds || old.endSeconds !== row.endSeconds) {
      changes.push({ kind: 'row-times', rowId: row.rowId, speakerKey: row.speakerKey, text: row.text,
        before: [old.startSeconds, old.endSeconds], after: [row.startSeconds, row.endSeconds] });
    }
  }
  for (const row of before) if (!current.has(row.rowId)) changes.push({ kind: 'row-removed', row: slim(row) });
  return changes;
}
