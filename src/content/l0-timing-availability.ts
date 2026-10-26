import type { LocalInferenceProgress } from '../core/types';

export type L0TimingAvailability = { validationOnly?: boolean; strictNumericPass?: boolean; productionApproved?: boolean } & (
  | { taskId: string; status: 'available' }
  | { taskId: string; status: 'unavailable'; error?: string }
  | { taskId: string; status: 'preparing' }
  | { taskId: string; status: 'queued'; position: number }
  | { taskId: string; status: 'running'; progress?: LocalInferenceProgress }
  | { taskId: string; status: 'retrying' });

const listeners = new Set<(availability: L0TimingAvailability) => void>();
let currentAvailability: L0TimingAvailability | null = null;
let retryHandler: (() => boolean) | null = null;

function sameProgress(left: LocalInferenceProgress | undefined, right: LocalInferenceProgress | undefined): boolean {
  return left?.phase === right?.phase && left?.completed === right?.completed &&
    left?.total === right?.total && left?.lane === right?.lane &&
    left?.model === right?.model && left?.unit === right?.unit &&
    left?.validationOnly === right?.validationOnly && left?.strictNumericPass === right?.strictNumericPass;
}

export function getL0TimingAvailability(): L0TimingAvailability | null {
  return currentAvailability;
}

export function publishL0TimingAvailability(availability: L0TimingAvailability): void {
  if (
    currentAvailability?.taskId === availability.taskId
    && currentAvailability.status === availability.status
    && currentAvailability.validationOnly === availability.validationOnly
    && currentAvailability.strictNumericPass === availability.strictNumericPass
    && currentAvailability.productionApproved === availability.productionApproved
    && (availability.status !== 'unavailable' || (currentAvailability.status === 'unavailable' && currentAvailability.error === availability.error))
    && (
      availability.status !== 'queued'
      || (currentAvailability.status === 'queued' && currentAvailability.position === availability.position)
    )
    && (
      availability.status !== 'running'
      || (currentAvailability.status === 'running' && sameProgress(currentAvailability.progress, availability.progress))
    )
  ) {
    return;
  }
  currentAvailability = availability;
  for (const listener of listeners) listener(availability);
}

export function subscribeL0TimingAvailability(
  listener: (availability: L0TimingAvailability) => void
): () => void {
  listeners.add(listener);
  if (currentAvailability) listener(currentAvailability);
  return () => listeners.delete(listener);
}

export function setL0TimingRetryHandler(handler: (() => boolean) | null): void {
  retryHandler = handler;
}

export function requestL0TimingRegeneration(): boolean {
  return retryHandler?.() === true;
}
