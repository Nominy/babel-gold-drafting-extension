import {
  isL0TimingAccessToken,
  isL0TimingTokenRequest,
  type L0TimingTokenResponse
} from '../core/l0-timing-token-protocol';

const TOKEN_KEY_PREFIX = 'babel-gold-drafting:l0-timing-token:';
const TOKEN_INDEX_KEY = 'babel-gold-drafting:l0-timing-token-index';
/**
 * Credentials retained for the most recently used tasks. An evicted task only loses
 * coordinator cache reuse: its next lookup returns 404 and timing is uploaded again.
 */
export const MAX_L0_TIMING_TOKENS = 200;

interface TimingTokenStorage {
  /** `null` reads every stored item (chrome.storage semantics). */
  get: (keys: string[] | null) => Promise<Record<string, unknown>>;
  set: (items: Record<string, unknown>) => Promise<void>;
  remove: (keys: string[]) => Promise<void>;
}

export type L0TimingTokenHandler = (
  message: unknown,
  sender: Pick<chrome.runtime.MessageSender, 'id'>,
  sendResponse: (response: L0TimingTokenResponse) => void
) => boolean;
export function createL0TimingTokenHandler(storage: TimingTokenStorage, extensionId: string): L0TimingTokenHandler {
  // Only allocations in progress live in memory; persisted credentials survive worker restarts.
  const allocations = new Map<string, Promise<string>>();
  // The recency index is one read-modify-write record shared by every task.
  let indexTail: Promise<unknown> = Promise.resolve();

  function getOrCreate(taskId: string): Promise<string> {
    const existing = allocations.get(taskId);
    if (existing) return existing;
    const allocation = indexTail.then(async () => {
      const key = `${TOKEN_KEY_PREFIX}${taskId}`;
      const stored = await storage.get([key, TOKEN_INDEX_KEY]);
      const storedToken = stored[key], storedIndex = stored[TOKEN_INDEX_KEY];
      // Task IDs, least recently used first. Before the index existed, adopt every stored credential once.
      const index = Array.isArray(storedIndex)
        ? storedIndex.filter((id): id is string => typeof id === 'string')
        : Object.keys(await storage.get(null)).filter((name) => name.startsWith(TOKEN_KEY_PREFIX))
          .map((name) => name.slice(TOKEN_KEY_PREFIX.length));
      if (isL0TimingAccessToken(storedToken) && Array.isArray(storedIndex) && index.at(-1) === taskId) return storedToken;
      let token: string;
      if (isL0TimingAccessToken(storedToken)) token = storedToken;
      else {
        const bytes = crypto.getRandomValues(new Uint8Array(32));
        token = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      }
      const recent = [...index.filter((id) => id !== taskId), taskId];
      const evicted = recent.splice(0, Math.max(0, recent.length - MAX_L0_TIMING_TOKENS));
      // Remove before shrinking the index, so a failed removal is retried rather than orphaned.
      if (evicted.length) await storage.remove(evicted.map((id) => `${TOKEN_KEY_PREFIX}${id}`));
      await storage.set({ [key]: token, [TOKEN_INDEX_KEY]: recent });
      return token;
    });
    indexTail = allocation.catch(() => undefined);
    allocations.set(taskId, allocation);
    void allocation.then(
      () => allocations.delete(taskId),
      () => allocations.delete(taskId)
    );
    return allocation;
  }

  return (
    message: unknown,
    sender: Pick<chrome.runtime.MessageSender, 'id'>,
    sendResponse: (response: L0TimingTokenResponse) => void
  ): boolean => {
    if (sender.id !== extensionId || !isL0TimingTokenRequest(message)) return false;
    const envelope = { type: message.type, version: message.version, taskId: message.taskId };
    void getOrCreate(message.taskId).then(
      (token) => sendResponse({ ...envelope, ok: true, token }),
      (error: unknown) => sendResponse({
        ...envelope,
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      })
    );
    return true;
  };
}

const runtime = globalThis.chrome?.runtime;
if (runtime?.onMessage && globalThis.chrome?.storage?.local) {
  runtime.onMessage.addListener(createL0TimingTokenHandler(chrome.storage.local, runtime.id));
}
