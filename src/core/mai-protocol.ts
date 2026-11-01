import type { BrokerRedistributionGroup } from './types';
import { isAudioChunk } from './local-model-offscreen-protocol';
import { hasOnlyKeys, isFiniteNumber, isRecord } from './guards';

export const MAI_MESSAGE_TYPE = 'babel-gold-drafting:mai';
export const MAI_PROTOCOL_VERSION = 1 as const;
export const MAI_MAX_AUDIO_BYTES = 512 * 1024 * 1024;
export type MaiOperation = 'upload' | 'timing' | 'lookup' | 'draft' | 'segment' | 'redistribute';
export interface MaiEnvelope {
  type: typeof MAI_MESSAGE_TYPE;
  version: typeof MAI_PROTOCOL_VERSION;
  requestId: string;
  operation: MaiOperation;
}
export interface MaiUploadRequest extends MaiEnvelope {
  operation: 'upload';
  transferId: string;
  chunkIndex: number;
  chunkCount: number;
  totalBytes: number;
  dataBase64: string;
}
export interface MaiSource {
  lane: string;
  trackId: string;
  transferId: string;
}
export interface MaiTimingRequest extends MaiEnvelope {
  operation: 'timing';
  taskId: string;
  sources: MaiSource[];
}
export interface MaiCacheRequest extends MaiEnvelope {
  operation: 'lookup' | 'draft';
  taskId: string;
}
export interface MaiSegmentRequest extends MaiEnvelope {
  operation: 'segment';
  taskId: string;
  lane: string;
  startSeconds: number;
  endSeconds: number;
}
export interface MaiRedistributeRequest extends MaiEnvelope {
  operation: 'redistribute';
  groups: BrokerRedistributionGroup[];
}
export type MaiRequest = MaiUploadRequest | MaiTimingRequest | MaiCacheRequest | MaiSegmentRequest | MaiRedistributeRequest;
export type MaiResponse = MaiEnvelope & (
  | { ok: true; result: unknown }
  | { ok: false; error: { code: string; message: string } }
);

function text(value: unknown, max = 4096): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}
function validGroups(value: unknown): value is BrokerRedistributionGroup[] {
  if (!Array.isArray(value) || value.length > 100) return false;
  const groups = value as BrokerRedistributionGroup[];
  return groups.every((group) => {
    if (!isRecord(group) ||
        !hasOnlyKeys(group, ['groupId', 'speakerKey', 'fullText', 'segments', 'draftAllocations']) ||
        !text(group.groupId) || !text(group.speakerKey) || typeof group.fullText !== 'string' ||
        group.fullText.length > 500_000 || !Array.isArray(group.segments) || group.segments.length > 5000 ||
        !Array.isArray(group.draftAllocations) || group.draftAllocations.length !== group.segments.length) return false;
    return group.segments.every((row) => isRecord(row) &&
      hasOnlyKeys(row, ['id', 'index', 'speakerKey', 'startSeconds', 'endSeconds', 'text']) && text(row.id) &&
      Number.isSafeInteger(row.index) && text(row.speakerKey) &&
      (row.startSeconds === null || isFiniteNumber(row.startSeconds)) &&
      (row.endSeconds === null || isFiniteNumber(row.endSeconds)) && typeof row.text === 'string' && row.text.length <= 500_000) &&
      group.draftAllocations.every((row) => isRecord(row) &&
        hasOnlyKeys(row, ['segmentId', 'text']) && text(row.segmentId) && typeof row.text === 'string' && row.text.length <= 500_000);
  }) && JSON.stringify(groups).length <= 2_000_000;
}
type MaiRequestCandidate = Partial<Omit<MaiUploadRequest, 'operation'> & Omit<MaiTimingRequest, 'operation'> &
  Omit<MaiCacheRequest, 'operation'> & Omit<MaiSegmentRequest, 'operation'> & Omit<MaiRedistributeRequest, 'operation'>> &
  { operation?: unknown };
export function isMaiRequest(input: unknown): input is MaiRequest {
  if (!isRecord(input)) return false;
  const value = input as MaiRequestCandidate;
  if (value.type !== MAI_MESSAGE_TYPE || value.version !== MAI_PROTOCOL_VERSION ||
      !text(value.requestId, 256)) return false;
  const base = ['type', 'version', 'requestId', 'operation'];
  if (value.operation === 'upload') {
    return hasOnlyKeys(value, [...base, 'transferId', 'chunkIndex', 'chunkCount', 'totalBytes', 'dataBase64']) &&
      text(value.transferId, 256) && isAudioChunk(value) &&
      (value.totalBytes as number) >= 44 && (value.totalBytes as number) <= MAI_MAX_AUDIO_BYTES;
  }
  if (value.operation === 'redistribute') return hasOnlyKeys(value, [...base, 'groups']) && validGroups(value.groups);
  if (!text(value.taskId, 8192)) return false;
  if (value.operation === 'lookup' || value.operation === 'draft') return hasOnlyKeys(value, [...base, 'taskId']);
  if (value.operation === 'segment') return hasOnlyKeys(value, [...base, 'taskId', 'lane', 'startSeconds', 'endSeconds']) &&
    text(value.lane, 256) && isFiniteNumber(value.startSeconds) && isFiniteNumber(value.endSeconds) &&
    value.startSeconds >= 0 && value.endSeconds > value.startSeconds;
  if (value.operation !== 'timing' || !hasOnlyKeys(value, [...base, 'taskId', 'sources']) ||
      !Array.isArray(value.sources) || value.sources.length !== 2) return false;
  return value.sources.every((source) => isRecord(source) &&
    hasOnlyKeys(source, ['lane', 'trackId', 'transferId']) && text(source.lane, 256) && text(source.trackId, 256) && text(source.transferId, 256)) &&
    new Set(value.sources.map((source) => source.lane.trim().toLocaleLowerCase())).size === 2 &&
    new Set(value.sources.map((source) => source.transferId)).size === 2;
}
export class MaiError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'MaiError';
  }
}
