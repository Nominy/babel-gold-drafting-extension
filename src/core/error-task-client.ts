import {D1_LOCAL_BUILD} from '@nominy/babel-lfm3/d1-channel';
import {
  ERROR_TASK_PORT_NAME, ERROR_TASK_PROVIDER_TIMEOUT_MS, ErrorTaskError, isErrorLabelDraft, isErrorTaskRequest,
  type ErrorTaskRequest, type ErrorTaskResult, type ErrorTaskAlignResult, type ErrorTaskDraftResult,
  type ErrorTaskProgress, type ErrorTaskResponseEnvelope
} from './error-task-protocol';

export interface ErrorTaskClientOptions { signal?: AbortSignal; onProgress?: (progress: ErrorTaskProgress) => void }
export function createErrorTaskClient(connect: () => chrome.runtime.Port) {
  function request(request: ErrorTaskRequest & { operation: 'align' }, options?: ErrorTaskClientOptions): Promise<ErrorTaskAlignResult>;
  function request(request: ErrorTaskRequest & { operation: 'draft' }, options?: ErrorTaskClientOptions): Promise<ErrorTaskDraftResult>;
  function request(request: ErrorTaskRequest, options?: ErrorTaskClientOptions): Promise<ErrorTaskResult>;
  function request(request: ErrorTaskRequest, options: ErrorTaskClientOptions = {}): Promise<ErrorTaskResult> {
    const { promise, resolve, reject } = Promise.withResolvers<ErrorTaskResult>();
      if (!isErrorTaskRequest(request)) { reject(new ErrorTaskError('invalid-request', 'Invalid error-task request.')); return promise; }
      if (options.signal?.aborted) { reject(new DOMException('Error-task request cancelled.', 'AbortError')); return promise; }
      let port: chrome.runtime.Port;
      try { port = connect(); }
      catch { reject(new ErrorTaskError('transport-unavailable', 'Couldn’t reach Gold Drafting. Reload the page and try again.')); return promise; }
      const requestId = crypto.randomUUID();
      let settled = false;
      const finish = (error?: Error, result?: ErrorTaskResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        options.signal?.removeEventListener('abort', abort);
        port.onMessage.removeListener(onMessage);
        port.onDisconnect.removeListener(onDisconnect);
        try { port.disconnect(); } catch { /* Already disconnected. */ }
        if (error) reject(error); else resolve(result!);
      };
      const abort = () => {
        try { port.postMessage({ type: 'cancel', version: 1, requestId }); } catch { /* Port may already be closed. */ }
        finish(new DOMException(D1_LOCAL_BUILD?'Local inference cancelled.':request.operation === 'align' ? 'ASR alignment cancelled.'
          : 'Error-task request cancelled. A dispatched paid call may finish into the durable cache.', 'AbortError'));
      };
      const onDisconnect = () => {
        // Consume Chrome's lastError without forwarding its possibly sensitive text.
        void globalThis.chrome?.runtime?.lastError;
        finish(new ErrorTaskError('transport-disconnected', D1_LOCAL_BUILD||request.operation === 'align' ? 'Gold Drafting disconnected. Reload the page and try again.'
          : 'Gold disconnected. A dispatched paid outcome may be cached or uncertain; no automatic retry was made.'));
      };
      const onMessage = (raw: unknown) => {
        const message = raw as ErrorTaskResponseEnvelope | null;
        if (!message || message.version !== 1 || message.requestId !== requestId) return;
        if (message.type === 'progress') {
          if (!message.progress || !['validating', 'cache', 'waiting-local', 'checking-remote', 'waiting-remote', 'waiting-provider', 'persisting', 'adapting'].includes(message.progress.phase) ||
              !Number.isFinite(message.progress.elapsedMs) || message.progress.elapsedMs < 0 || message.progress.providerStreaming !== false ||
              message.progress.completed !== 0 || message.progress.total !== 1) {
            finish(new ErrorTaskError('invalid-response', 'Gold returned invalid progress.')); return;
          }
          if(D1_LOCAL_BUILD && request.operation==='draft'){clearTimeout(deadline);deadline=setTimeout(onTimeout,30_000);}
          try { options.onProgress?.(message.progress); } catch { /* A UI callback must not interrupt durable provider work. */ }
        } else if (message.type === 'error') {
          if (typeof message.error?.code !== 'string' || typeof message.error?.message !== 'string') {
            finish(new ErrorTaskError('invalid-response', 'Gold returned an invalid error response.')); return;
          }
          finish(new ErrorTaskError(message.error.code, message.error.message));
        } else if (message.type === 'result') {
          const result = message.result;
          const receipt = result?.receipt;
          const valid = (request.operation === 'draft' ? receipt?.provider === (D1_LOCAL_BUILD?'local':'openrouter')
            : receipt?.provider === 'local' || receipt?.provider === 'remote') && typeof receipt.model === 'string' && Boolean(receipt.model.trim()) &&
            (request.operation === 'draft' ? 'draft' in result && isErrorLabelDraft(result.draft) :
              'words' in result && Array.isArray(result.words) && result.words.length > 0 && result.words.every((word, index, words) =>
                typeof word?.text === 'string' && Boolean(word.text.trim()) && Number.isFinite(word.startSeconds) && Number.isFinite(word.endSeconds) &&
                word.startSeconds >= 0 && word.endSeconds > word.startSeconds && word.endSeconds <= request.audio.endSeconds - request.audio.startSeconds + 0.001 &&
                (index === 0 || word.startSeconds >= words[index - 1].startSeconds)));
          if (!valid) finish(new ErrorTaskError('invalid-response', 'Gold returned an invalid error-task result.'));
          else finish(undefined, result);
        } else finish(new ErrorTaskError('invalid-response', 'Gold returned an unknown error-task response.'));
      };
      const onTimeout = () => {
        try { port.postMessage({ type: 'cancel', version: 1, requestId }); } catch { /* Port may already be closed. */ }
        finish(new ErrorTaskError('transport-timeout', D1_LOCAL_BUILD?'Local inference stopped reporting progress.':request.operation === 'align' ? 'Timestamps took too long. Try again.'
          : 'Gold response timed out. The paid outcome may be cached or uncertain; no automatic retry was made.'));
      };
      let deadline=setTimeout(onTimeout,ERROR_TASK_PROVIDER_TIMEOUT_MS + 30_000);
      port.onMessage.addListener(onMessage);
      port.onDisconnect.addListener(onDisconnect);
      options.signal?.addEventListener('abort', abort, { once: true });
      if (options.signal?.aborted) { abort(); return promise; }
      try { port.postMessage({ type: 'request', version: 1, requestId, request }); }
      catch { finish(new ErrorTaskError('transport-unavailable', 'Couldn’t send the request. Reload the page and try again.')); }
    return promise;
  }
  return request;
}
export const requestErrorTask = createErrorTaskClient(() => {
  const runtime = globalThis.chrome?.runtime;
  if (!runtime?.connect) throw new ErrorTaskError('transport-unavailable', 'Couldn’t reach Gold Drafting. Make sure it’s on and reload the page.');
  return runtime.connect({ name: ERROR_TASK_PORT_NAME });
});
