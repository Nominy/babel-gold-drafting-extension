import { AI_BROKER_EXTERNAL_MESSAGE_TYPE } from './ai-broker-protocol';

/** Babel Helper Community Center operations on the `babel-gold-drafting:ai-broker` v1 envelope (one-shot messages only). */
export type CommunityOperation = 'communityStatus' | 'settingsSchema' | 'settingsUpdate' | 'openOptions';

interface CommunityBaseRequest {
  type: typeof AI_BROKER_EXTERNAL_MESSAGE_TYPE;
  version: 1;
  requestId?: string;
}

export type CommunityRequest =
  | (CommunityBaseRequest & { operation: 'communityStatus' | 'settingsSchema' | 'openOptions' })
  | (CommunityBaseRequest & { operation: 'settingsUpdate'; key: string; value: unknown });

export type SettingsField = { key: string; label: string; help?: string; disabled?: boolean } & (
  | { type: 'boolean'; value: boolean }
  | { type: 'select'; value: string; options: Array<{ value: string; label: string }> }
  | { type: 'number'; value: number; min: number; max: number; step: number; unit?: string }
  | { type: 'text'; value: string; placeholder?: string; maxLength: number }
  | { type: 'status'; value: string }
);

export interface SettingsGroup {
  id: string;
  title: string;
  description?: string;
  fields: SettingsField[];
}

export interface SettingsSchema {
  extension: 'helper' | 'gold' | 'review-helper';
  version: string;
  groups: SettingsGroup[];
}

/** 'outdated': models of an older release are installed; this Gold needs the current release downloaded. */
export type CommunityModelState = 'missing' | 'outdated' | 'downloading' | 'ready' | 'error';
export type CommunityVolunteerState = 'disabled' | 'connecting' | 'connected' | 'busy' | 'error';
export type CommunityServerId = 'review-backend' | 'swarm' | 'remote-gpu';

export interface CommunityServerStatus {
  id: CommunityServerId;
  label: string;
  ok: boolean;
  checkedAt: string;
  detail: string;
  stats?: { workers: number; jobs: number; queued: number };
}

export interface CommunityStatusResponse {
  ok: true;
  gold: {
    version: string;
    provider: 'local' | 'remote';
    models: {
      status: CommunityModelState;
      tested: boolean;
      detail?: string;
      /** The model release this Gold drafts with, and its download size in bytes. */
      release: string;
      downloadBytes: number;
      /** With 'outdated': the release that is installed ('' when unnamed). */
      installedRelease?: string;
    };
    volunteer: { enabled: boolean; status: CommunityVolunteerState; detail?: string };
  };
  servers: CommunityServerStatus[];
}

export interface CommunitySchemaResponse {
  ok: true;
  schema: SettingsSchema;
}

export interface CommunityFailureResponse {
  ok: false;
  /** One plain sentence for transcribers. */
  error: string;
}

export type CommunityResponse =
  | CommunityStatusResponse
  | CommunitySchemaResponse
  | { ok: true }
  | CommunityFailureResponse;

const COMMUNITY_OPERATIONS: readonly string[] = ['communityStatus', 'settingsSchema', 'settingsUpdate', 'openOptions'];

/** Matches the envelope and a Community Center operation; payload shape is validated by the handler. */
export function isCommunityEnvelope(message: unknown): message is { type: string; version: 1; operation: CommunityOperation } & Record<string, unknown> {
  if (!message || typeof message !== 'object') return false;
  const value = message as { type?: unknown; version?: unknown; operation?: unknown };
  return value.type === AI_BROKER_EXTERNAL_MESSAGE_TYPE && value.version === 1 &&
    typeof value.operation === 'string' && COMMUNITY_OPERATIONS.includes(value.operation);
}

const BASE_KEYS = ['type', 'version', 'operation', 'requestId'];

/** Rejects unexpected fields so a malformed request never reaches settings storage. */
export function parseCommunityRequest(message: { operation: CommunityOperation } & Record<string, unknown>): CommunityRequest | null {
  const allowed = message.operation === 'settingsUpdate' ? [...BASE_KEYS, 'key', 'value'] : BASE_KEYS;
  if (Object.keys(message).some((key) => !allowed.includes(key))) return null;
  if (message.requestId !== undefined && typeof message.requestId !== 'string') return null;
  if (message.operation === 'settingsUpdate') {
    if (typeof message.key !== 'string' || !message.key || !('value' in message)) return null;
  }
  return message as unknown as CommunityRequest;
}
