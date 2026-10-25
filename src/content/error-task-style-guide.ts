import { ErrorTaskError, isErrorTaskStyleGuide, type ErrorTaskStyleGuide } from '../core/error-task-protocol';

interface StyleGuideOptions { signal?: AbortSignal; fetch?: typeof fetch; origin?: string }
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Read the same project-owned tRPC guide as Babel's native Style guide panel. */
export async function fetchErrorTaskStyleGuide(projectId: string, options: StyleGuideOptions = {}): Promise<ErrorTaskStyleGuide> {
  if (!projectId || projectId.length > 256 || /[\s\u0000-\u001f\u007f]/u.test(projectId)) {
    throw new ErrorTaskError('style-guide-project', 'The native project ID is unavailable for its style guide.');
  }
  options.signal?.throwIfAborted();
  const url = new URL('/api/trpc/project.getProjectStyleGuide', options.origin ?? window.location.origin);
  url.searchParams.set('batch', '1');
  url.searchParams.set('input', JSON.stringify({ 0: { json: { projectId } } }));
  const deadline = AbortSignal.timeout(15_000);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  let response: Response;
  try {
    response = await (options.fetch ?? globalThis.fetch)(url, {
      method: 'GET', credentials: 'same-origin', headers: { Accept: 'application/json' },
      cache: 'no-store', redirect: 'error', signal
    });
  } catch {
    options.signal?.throwIfAborted();
    throw new ErrorTaskError('style-guide-unavailable', 'The project style guide could not be loaded or timed out. No Clef request was sent.');
  }
  if (!response.ok) throw new ErrorTaskError('style-guide-unavailable', `The project style guide request failed (HTTP ${response.status}). No Clef request was sent.`);
  let payload: unknown;
  try { payload = await response.json(); }
  catch { throw new ErrorTaskError('style-guide-invalid', 'Babel returned an invalid style-guide response. No Clef request was sent.'); }
  options.signal?.throwIfAborted();
  const item: unknown = Array.isArray(payload) && payload.length === 1 ? payload[0] : null;
  const result = record(item) && record(item.result) ? item.result : null;
  const data = result && record(result.data) ? result.data.json : null;
  if (!record(data)) throw new ErrorTaskError('style-guide-unavailable', 'No current project style guide is available. No Clef request was sent.');
  const guide = { projectId, id: data.id, version: data.version, createdAt: data.createdAt, content: data.content };
  if (!isErrorTaskStyleGuide(guide)) {
    throw new ErrorTaskError('style-guide-invalid', 'The project style guide is incomplete or exceeds the supported size. It was not truncated or sent to Clef.');
  }
  return guide;
}
