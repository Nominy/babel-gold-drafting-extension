import { createLogMelFloat16Task } from '../core/local-asr-frontend';
import type { AsrFrontendRequest, AsrFrontendResponse } from '../core/local-asr-frontend-protocol';

// Progress is reported between eight-frame slices; the host cancels by terminating this worker.
const FRAMES_PER_SLICE = 8;
const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<AsrFrontendRequest>) => void) | null;
  postMessage(message: AsrFrontendResponse, transfer?: Transferable[]): void;
};

scope.onmessage = ({ data: { id, samples } }) => {
  const started = performance.now();
  let lastProgress = started;
  try {
    const task = createLogMelFloat16Task(samples);
    scope.postMessage({ type: 'progress', id, completed: 0, total: task.frames, elapsedMs: performance.now() - started });
    while (task.completed < task.frames) {
      task.advance(FRAMES_PER_SLICE);
      const now = performance.now();
      if (now - lastProgress >= 100 || task.completed === task.frames) {
        scope.postMessage({ type: 'progress', id, completed: task.completed, total: task.frames, elapsedMs: now - started });
        lastProgress = now;
      }
    }
    scope.postMessage({ type: 'result', id, data: task.data, frames: task.frames }, [task.data.buffer]);
  } catch (error) {
    scope.postMessage({ type: 'error', id, message: error instanceof Error ? error.message : String(error) });
  }
};
