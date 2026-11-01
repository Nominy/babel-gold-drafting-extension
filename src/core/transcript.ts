import { readAudioEnhancementState } from '@nominy/babel-babel-runtime';
import { PAGE_TASK_ID_ATTRIBUTE } from './audio-intercept-protocol';
import { dispatchTranscriptEvent, parseTranscriptEvent, TRANSCRIPT_REQUEST_EVENT, TRANSCRIPT_RESPONSE_EVENT, type TranscriptRequest, type TranscriptResponse, type TranscriptTaskIdentity, type DraftRowText } from './transcript-protocol';
import type { ApplyDraftResult, DiffPreviewItem, DraftRowResult, TranscriptJob, TranscriptRow } from './types';


export function buildJobId(locationLike: Pick<Location, 'pathname' | 'search'> = window.location): string {
  const search = locationLike.search || '';
  const pathname = locationLike.pathname || '';
  const query = new URLSearchParams(search);
  const explicitId = ['jobId', 'transcriptionChunkId', 'annotationId', 'id']
    .map((key) => query.get(key)?.trim() || '')
    .find(Boolean);

  return explicitId || `${pathname}${search}`;
}

/** Rows matter only for an unscoped (route-derived) task; native identities are task-scoped. */
export function buildCanonicalTaskIdentity(
  job: Pick<TranscriptJob, 'jobId' | 'taskScoped' | 'audioVariantKey' | 'audioDependent'> & { rows?: TranscriptRow[] }
): string {
  let stableLaneIds: string[] = [];
  if (!job.taskScoped) {
    const rows = job.rows ?? [];
    const processedRecordingIds = rows
      .map((row) => row.processedRecordingId?.trim() || '')
      .filter(Boolean);
    const laneValues = processedRecordingIds.length > 0
      ? processedRecordingIds
      : rows.map((row) => row.speakerKey.trim()).filter(Boolean);
    stableLaneIds = Array.from(new Set(laneValues)).sort();
  }
  return JSON.stringify({
    version: 1,
    baseTaskId: job.jobId.trim(),
    stableLaneIds,
    ...(job.audioDependent !== false && job.audioVariantKey ? { audioVariantKey: job.audioVariantKey } : {})
  });
}

function nativeDocument(root: ParentNode): Document {
  const documentRef = 'documentElement' in root ? root as Document : (root as Node).ownerDocument;
  if (!documentRef) throw new Error('Native transcript document is unavailable.');
  return documentRef;
}

function requestNative(
  root: ParentNode,
  operation: 'capture' | 'identity'
): { documentRef: Document; response: TranscriptResponse | undefined } {
  const documentRef = nativeDocument(root);
  const requestId = crypto.randomUUID();
  const pending: { response?: TranscriptResponse } = {};
  const receive = (event: Event): void => {
    const value = parseTranscriptEvent(event) as TranscriptResponse | null;
    if (value?.version === 1 && value.requestId === requestId) pending.response = value;
  };
  documentRef.addEventListener(TRANSCRIPT_RESPONSE_EVENT, receive);
  try {
    dispatchTranscriptEvent(documentRef, TRANSCRIPT_REQUEST_EVENT, { version: 1, requestId, operation });
  } finally {
    documentRef.removeEventListener(TRANSCRIPT_RESPONSE_EVENT, receive);
  }
  if (pending.response && !pending.response.ok) throw new Error(pending.response.error);
  return { documentRef, response: pending.response };
}

function unmountedTaskIdentity(documentRef: Document, locationLike: Pick<Location, 'pathname' | 'search'>): TranscriptTaskIdentity {
  // Audio identity remains available before transcript mount. This is not an
  // editable snapshot: apply always requires a live MAIN-world capture.
  const taskId = documentRef.documentElement?.getAttribute(PAGE_TASK_ID_ATTRIBUTE)?.trim();
  const audio = readAudioEnhancementState(documentRef);
  return {
    jobId: taskId || buildJobId(locationLike), readOnly: true,
    ...(taskId ? { taskScoped: true } : {}),
    ...(taskId && audio?.taskId === taskId && audio.strength > 0 ? { audioVariantKey: audio.variantKey } : {})
  };
}

export function captureTranscriptJob(
  root: ParentNode = document,
  locationLike: Pick<Location, 'pathname' | 'search'> = window.location
): TranscriptJob {
  const { documentRef, response } = requestNative(root, 'capture');
  if (!response) return { ...unmountedTaskIdentity(documentRef, locationLike), rows: [] };
  if (!('job' in response)) throw new Error('Invalid native transcript capture response.');
  return response.job;
}

/**
 * Reads only the native task/source identity for ownership guards. It equals
 * the identity of a full capture taken at the same moment, without filtering,
 * sorting, or serializing transcript rows.
 */
export function readTranscriptTaskIdentity(
  root: ParentNode = document,
  locationLike: Pick<Location, 'pathname' | 'search'> = window.location
): TranscriptTaskIdentity {
  const { documentRef, response } = requestNative(root, 'identity');
  if (!response) return unmountedTaskIdentity(documentRef, locationLike);
  if (!('identity' in response)) throw new Error('Invalid native transcript identity response.');
  return response.identity;
}

/** A model may never emit "..." attached to the end of a word; it only prefixes a following word. */
export function removeWordFinalEllipsis(text: string): string {
  return text.replace(/(?<=[\p{L}\p{N}])(?:\.\.\.|…)(?![\p{L}\p{N}])/gu, '');
}

export async function applyDraftRows(
  draftRows: DraftRowText[],
  expected: TranscriptJob,
  root: ParentNode = document
): Promise<ApplyDraftResult> {
  const documentRef = nativeDocument(root);
  const request: TranscriptRequest = {
    version: 1, requestId: crypto.randomUUID(), operation: 'apply', expected,
    rows: draftRows.map(({ rowId, rewrittenText }) => ({ rowId, rewrittenText }))
  };
  const { promise, resolve, reject } = Promise.withResolvers<ApplyDraftResult>();
  const cleanup = (): void => {
    clearTimeout(timeout);
    documentRef.removeEventListener(TRANSCRIPT_RESPONSE_EVENT, receive);
  };
  const receive = (event: Event): void => {
    const response = parseTranscriptEvent(event) as TranscriptResponse | null;
    if (response?.version !== 1 || response.requestId !== request.requestId) return;
    cleanup();
    if (!response.ok) reject(new Error(response.error));
    else if ('result' in response) resolve(response.result);
    else reject(new Error('Invalid native transcript apply response.'));
  };
  const timeout = setTimeout(() => {
    cleanup();
    reject(new Error('Native transcript apply timed out. Check the current transcript before retrying.'));
  }, 30000);
  documentRef.addEventListener(TRANSCRIPT_RESPONSE_EVENT, receive);
  dispatchTranscriptEvent(documentRef, TRANSCRIPT_REQUEST_EVENT, request);
  return promise;
}

export function restoreCapturedRows(
  job: TranscriptJob,
  expected: TranscriptJob,
  root: ParentNode = document
): Promise<ApplyDraftResult> {
  expected = { ...expected, audioDependent: job.audioDependent };
  const currentById = new Map(expected.rows.map((row) => [row.rowId, row]));
  if (buildCanonicalTaskIdentity(job) !== buildCanonicalTaskIdentity(expected) ||
    job.rows.length !== expected.rows.length || job.rows.some((row) => {
      const current = currentById.get(row.rowId);
      return !current || current.processedRecordingId !== row.processedRecordingId ||
        current.speakerKey !== row.speakerKey || current.startSeconds !== row.startSeconds || current.endSeconds !== row.endSeconds;
    })) {
    return Promise.reject(new Error('The task or transcript structure changed. The original snapshot cannot be restored.'));
  }
  return applyDraftRows(job.rows.map((row) => ({ rowId: row.rowId, rewrittenText: row.text })), expected, root);
}

export function buildDiffPreviewItems(originalRows: TranscriptRow[], draftRows: DraftRowResult[]): DiffPreviewItem[] {
  const originalById = new Map(originalRows.map((row) => [row.rowId, row]));

  return draftRows
    .map<DiffPreviewItem | null>((draftRow) => {
      const original = originalById.get(draftRow.rowId);
      if (!original) {
        return null;
      }

      const before = original.text;
      const after = draftRow.rewrittenText;
      if (before === after && draftRow.status !== 'failed') {
        return null;
      }

      return {
        rowId: draftRow.rowId,
        index: original.index,
        before,
        after,
        status: draftRow.status,
        warnings: [...draftRow.warnings]
      };
    })
    .filter((item): item is DiffPreviewItem => item !== null)
    .sort((left, right) => left.index - right.index);
}
