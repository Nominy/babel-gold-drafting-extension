import { ErrorTaskError, isErrorTaskStyleGuide, type ErrorTaskStyleGuide } from '../core/error-task-protocol';

interface StyleGuideOptions { signal?: AbortSignal; fetch?: typeof fetch; origin?: string }
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Read the project-owned document used by Babel's Docs panel. */
export async function fetchErrorTaskStyleGuide(projectId: string, options: StyleGuideOptions = {}): Promise<ErrorTaskStyleGuide> {
  if (!projectId || projectId.length > 256 || /[\s\u0000-\u001f\u007f]/u.test(projectId)) {
    throw new ErrorTaskError('style-guide-project', 'Couldn’t find this project’s style guide. Reload the page.');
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
      throw new ErrorTaskError('style-guide-unavailable', 'Couldn’t load the style guide. Check your connection and try again.');
    }
    if (!response.ok) throw new ErrorTaskError('style-guide-unavailable', `Couldn’t load the style guide (HTTP ${response.status}). Try again.`);
    let payload: unknown;
    try { payload = await response.json(); }
    catch { throw new ErrorTaskError('style-guide-invalid', 'Couldn’t read the style guide. Try again.'); }
    signal.throwIfAborted();
    const item: unknown = Array.isArray(payload) && payload.length === 1 ? payload[0] : null;
    const result = record(item) && record(item.result) ? item.result : null;
    const data = result && record(result.data) ? result.data.json : null;
    if (data === null || data === undefined) throw new ErrorTaskError('style-guide-unavailable', 'This project has no style guide in Docs.');
    return data;
  }
  const documents = await readDocumentApi('listProjectDocuments', { projectId });
  if (!Array.isArray(documents)) throw new ErrorTaskError('style-guide-invalid', 'Couldn’t read the style guide. Try again.');
  const guides = documents.filter((document): document is Record<string, unknown> => record(document) &&
    document.showInTaskTool === true && document.kind === 'markdown' &&
    (typeof document.label === 'string' && /^style\s+guide$/iu.test(document.label.trim()) ||
      typeof document.name === 'string' && /\bstyle\s+guide\b/iu.test(document.name)));
  if (guides.length !== 1 || typeof guides[0].documentId !== 'string' || !guides[0].documentId) {
    throw new ErrorTaskError('style-guide-unavailable', guides.length > 1
      ? 'This project has more than one style guide in Docs.'
      : 'This project has no style guide in Docs.');
  }
  const documentId = guides[0].documentId;
  const document = await readDocumentApi('getProjectDocument', { projectId, documentId });
  if (!record(document) || document.documentId !== documentId || document.kind !== 'markdown' ||
      !record(document.latest) || !record(document.body) || document.body.kind !== 'markdown') {
    throw new ErrorTaskError('style-guide-invalid', 'Couldn’t read the style guide. Try again.');
  }
  const guide = { projectId, id: documentId, version: document.latest.version,
    createdAt: document.latest.createdAt, content: document.body.content };
  if (!isErrorTaskStyleGuide(guide)) {
    throw new ErrorTaskError('style-guide-invalid', 'The style guide is incomplete or too long.');
  }
  return guide;
}
