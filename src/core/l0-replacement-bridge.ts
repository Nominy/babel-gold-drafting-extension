import type { L0DraftRow } from '@nominy/babel-inference-core/contracts';
import type { TranscriptJob } from './types';

export const L0_REPLACE_REQUEST_TYPE = 'babel-gold-drafting:l0-replace-request';
export const L0_REPLACE_RESPONSE_TYPE = 'babel-gold-drafting:l0-replace-response';
export const L0_REPLACE_READY_REQUEST_TYPE = 'babel-gold-drafting:l0-replace-ready-request';
export const L0_REPLACE_READY_RESPONSE_TYPE = 'babel-gold-drafting:l0-replace-ready-response';
const L0_REPLACE_PROTOCOL_VERSION = 1;
const L0_REPLACE_TIMEOUT_MS = 300000;
const L0_REPLACE_READY_TIMEOUT_MS = 5000;

/**
 * The replacement rewrites the whole native transcript, but only lanes whose Original audio was captured are timed
 * and drafted (timing admits a missing peer): an untimed lane keeps its native rows unchanged instead of losing them.
 * Refuses (writes nothing) when such a row has no times to keep.
 */
export function keepUntimedLaneRows(drafted: readonly L0DraftRow[], expected: TranscriptJob,
  timedLanes: Iterable<string>): L0DraftRow[] {
  const timed = new Set([...timedLanes].map((lane) => lane.trim().toLocaleLowerCase()));
  const kept = expected.rows.filter((row) => !timed.has(row.speakerKey.trim().toLocaleLowerCase()));
  if (kept.some((row) => !Number.isFinite(row.startSeconds) || !Number.isFinite(row.endSeconds))) {
    throw new Error('Audio for a speaker is missing and their segments have no times to keep. Play the task audio and try again.');
  }
  return [...drafted, ...kept.map((row) => ({ id: row.rowId, lane: row.speakerKey, startSeconds: row.startSeconds as number,
    endSeconds: row.endSeconds as number, text: row.text }))];
}

export interface L0CreatedRowMapping {
  id: string;
  annotationId: string;
  lane: string;
  startSeconds: number;
  endSeconds: number;
}

type L0ReplaceResponse =
  | {
      type: typeof L0_REPLACE_RESPONSE_TYPE;
      version: 1;
      requestId: string;
      ok: true;
      created: L0CreatedRowMapping[];
    }
  | {
      type: typeof L0_REPLACE_RESPONSE_TYPE;
      version: 1;
      requestId: string;
      ok: false;
      reason: string;
      message: string;
    };

function isCreatedMapping(value: unknown): value is L0CreatedRowMapping {
  return Boolean(
    value &&
      typeof value === 'object' &&
      'id' in value &&
      typeof value.id === 'string' &&
      'annotationId' in value &&
      typeof value.annotationId === 'string' &&
      'lane' in value &&
      typeof value.lane === 'string' &&
      'startSeconds' in value &&
      typeof value.startSeconds === 'number' &&
      'endSeconds' in value &&
      typeof value.endSeconds === 'number'
  );
}

function isReplaceResponse(value: unknown, requestId: string): value is L0ReplaceResponse {
  if (
    !value ||
    typeof value !== 'object' ||
    !('type' in value) ||
    value.type !== L0_REPLACE_RESPONSE_TYPE ||
    !('version' in value) ||
    value.version !== L0_REPLACE_PROTOCOL_VERSION ||
    !('requestId' in value) ||
    value.requestId !== requestId ||
    !('ok' in value) ||
    typeof value.ok !== 'boolean'
  ) {
    return false;
  }
  if (value.ok) {
    return 'created' in value && Array.isArray(value.created) && value.created.every(isCreatedMapping);
  }
  return (
    'reason' in value &&
    typeof value.reason === 'string' &&
    'message' in value &&
    typeof value.message === 'string'
  );
}

function createRequestId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `l0-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Pings the Helper's L0 replacement listener. Resolves `true` when a Helper
 * that speaks the ready protocol answers, `false` when nobody answers in time.
 * A timeout never aborts: Helper builds that predate the ready ping still
 * serve the replacement request itself, so the caller proceeds on the direct
 * request path exactly as before the ping existed.
 */
export function requireL0ReplacementConsumer(signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  const requestId = createRequestId();
  const { promise, resolve, reject } = Promise.withResolvers<boolean>();
  let settled = false;
  const cleanup = (): void => {
    settled = true;
    window.clearTimeout(timeoutId);
    window.removeEventListener('message', onMessage);
    signal?.removeEventListener('abort', onAbort);
  };
  const onAbort = (): void => {
    if (settled) return;
    cleanup();
    reject(signal?.reason ?? new DOMException('Draft cancelled', 'AbortError'));
  };
  const onMessage = (event: MessageEvent): void => {
    const data = event.data;
    if (
      settled || (event.source && event.source !== window)
      || !data || typeof data !== 'object'
      || data.type !== L0_REPLACE_READY_RESPONSE_TYPE
      || data.version !== L0_REPLACE_PROTOCOL_VERSION
      || data.requestId !== requestId
    ) return;
    cleanup();
    resolve(true);
  };
  const timeoutId = window.setTimeout(() => {
    if (settled) return;
    cleanup();
    console.warn(
      `[babel-gold-drafting] Babel Helper did not confirm L0 replacement readiness within ${L0_REPLACE_READY_TIMEOUT_MS}ms; sending the replacement request directly.`
    );
    resolve(false);
  }, L0_REPLACE_READY_TIMEOUT_MS);
  window.addEventListener('message', onMessage);
  signal?.addEventListener('abort', onAbort, { once: true });
  window.postMessage({
    type: L0_REPLACE_READY_REQUEST_TYPE,
    version: L0_REPLACE_PROTOCOL_VERSION,
    requestId
  }, '*');
  return promise;
}

export function replaceTranscriptWithL0Rows(rows: L0DraftRow[], expected: TranscriptJob): Promise<L0CreatedRowMapping[]> {
  if (!rows.length) {
    throw new Error('L0 replacement requires at least one returned row.');
  }
  if (!expected.taskScoped || !expected.jobId || expected.readOnly) {
    throw new Error('Open an editable task in Babel first.');
  }
  const requestId = createRequestId();

  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      window.clearTimeout(timeoutId);
      window.removeEventListener('message', onMessage);
    };
    const onMessage = (event: MessageEvent): void => {
      if ((event.source && event.source !== window) || !isReplaceResponse(event.data, requestId)) {
        return;
      }
      cleanup();
      if (!event.data.ok) {
        reject(new Error(`Couldn’t insert the draft. ${event.data.message} (${event.data.reason})`));
        return;
      }
      if (event.data.created.length !== rows.length) {
        reject(new Error(`Only ${event.data.created.length} of ${rows.length} segments were inserted. Reload the task and try again.`));
        return;
      }
      const expectedRows = new Map(rows.map((row) => [row.id, row]));
      const returnedIds = new Set<string>();
      const annotationIds = new Set<string>();
      for (const mapping of event.data.created) {
        const source = expectedRows.get(mapping.id);
        if (!source || !mapping.annotationId.trim() || returnedIds.has(mapping.id) ||
          annotationIds.has(mapping.annotationId) || mapping.lane !== source.lane ||
          !Number.isFinite(mapping.startSeconds) || !Number.isFinite(mapping.endSeconds) ||
          Math.abs(mapping.startSeconds - source.startSeconds) > 0.001 ||
          Math.abs(mapping.endSeconds - source.endSeconds) > 0.001) {
          reject(new Error('L0 transcript replacement returned invalid annotation identities or timings.'));
          return;
        }
        returnedIds.add(mapping.id);
        annotationIds.add(mapping.annotationId);
      }
      resolve(event.data.created);
    };
    const timeoutId = window.setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for Babel Helper. Make sure it’s on, reload Babel, and try again.'));
    }, L0_REPLACE_TIMEOUT_MS);

    window.addEventListener('message', onMessage);
    window.postMessage(
      {
        type: L0_REPLACE_REQUEST_TYPE,
        version: L0_REPLACE_PROTOCOL_VERSION,
        requestId,
        expectedReviewActionId: expected.jobId,
        expectedRows: expected.rows,
        rows: rows.map(({ id, lane, startSeconds, endSeconds, text }) => ({
          id,
          lane,
          startSeconds,
          endSeconds,
          text
        }))
      },
      '*'
    );
  });
}
