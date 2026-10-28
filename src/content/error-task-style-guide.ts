import { ErrorTaskError, isErrorTaskStyleGuide, type ErrorTaskStyleGuide } from '../core/error-task-protocol';

interface StyleGuideOptions { signal?: AbortSignal; fetch?: typeof fetch; origin?: string }
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Read the project-owned document used by Babel's Docs panel. */
export async function fetchErrorTaskStyleGuide(projectId: string, options: StyleGuideOptions = {}): Promise<ErrorTaskStyleGuide> {
  if (!projectId || projectId.length > 256 || /[\s\u0000-\u001f\u007f]/u.test(projectId)) {
    throw new ErrorTaskError('style-guide-project', 'The native project ID is unavailable for its style guide.');
  }
  options.signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(15_000);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  async function readDocumentApi(procedure: string, input: Record<string, string>): Promise<unknown> {
    signal.throwIfAborted();
    const url = new URL(`/api/trpc/project.${procedure}`, options.origin ?? window.location.origin);
    url.searchParams.set('batch', '1');
    url.searchParams.set('input', JSON.stringify({ 0: { json: input } }));
    let response: Response;
    try {
      response = await (options.fetch ?? globalThis.fetch)(url, {
        method: 'GET', credentials: 'same-origin', headers: { Accept: 'application/json' },
        cache: 'no-store', redirect: 'error', signal
      });
    } catch {
      options.signal?.throwIfAborted();
      throw new ErrorTaskError('style-guide-unavailable', 'The project Docs could not be loaded or timed out. No Clef request was sent.');
    }
    if (!response.ok) throw new ErrorTaskError('style-guide-unavailable', `The project Docs request failed (HTTP ${response.status}). No Clef request was sent.`);
    let payload: unknown;
    try { payload = await response.json(); }
    catch { throw new ErrorTaskError('style-guide-invalid', 'Babel returned an invalid Docs response. No Clef request was sent.'); }
    signal.throwIfAborted();
    const item: unknown = Array.isArray(payload) && payload.length === 1 ? payload[0] : null;
    const result = record(item) && record(item.result) ? item.result : null;
    const data = result && record(result.data) ? result.data.json : null;
    if (data === null || data === undefined) throw new ErrorTaskError('style-guide-unavailable', 'No current project style guide is available in Docs. No Clef request was sent.');
    return data;
  }
  const documents = await readDocumentApi('listProjectDocuments', { projectId });
  if (!Array.isArray(documents)) throw new ErrorTaskError('style-guide-invalid', 'Babel returned an invalid project document list.');
  const guides = documents.filter((document): document is Record<string, unknown> => record(document) &&
    document.showInTaskTool === true && document.kind === 'markdown' &&
    (typeof document.label === 'string' && /^style\s+guide$/iu.test(document.label.trim()) ||
      typeof document.name === 'string' && /\bstyle\s+guide\b/iu.test(document.name)));
  if (guides.length !== 1 || typeof guides[0].documentId !== 'string' || !guides[0].documentId) {
    throw new ErrorTaskError('style-guide-unavailable', guides.length > 1
      ? 'The project has multiple style guides in Docs; an unambiguous guide is required.'
      : 'No current project style guide is available in Docs. No Clef request was sent.');
  }
  const documentId = guides[0].documentId;
  const document = await readDocumentApi('getProjectDocument', { projectId, documentId });
  if (!record(document) || document.documentId !== documentId || document.kind !== 'markdown' ||
      !record(document.latest) || !record(document.body) || document.body.kind !== 'markdown') {
    throw new ErrorTaskError('style-guide-invalid', 'Babel returned a different or incomplete project style-guide document.');
  }
  const guide = { projectId, id: documentId, version: document.latest.version,
    createdAt: document.latest.createdAt, content: document.body.content };
  if (!isErrorTaskStyleGuide(guide)) {
    throw new ErrorTaskError('style-guide-invalid', 'The project style guide is incomplete or exceeds the supported size. It was not truncated or sent to Clef.');
  }
  return guide;
}
