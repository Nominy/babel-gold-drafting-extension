import type { L0CreatedRowMapping } from './l0-replacement-bridge';
import type { L0DraftRow } from '@nominy/babel-inference-core/contracts';
import type { TranscriptRow } from './types';

/**
 * Babel displays segment timestamps rounded to hundredths of a second. The
 * largest round-to-nearest error is 0.005s; the epsilon absorbs binary
 * floating-point representation at that boundary.
 */
export const L0_VISIBLE_TIMESTAMP_TOLERANCE_SECONDS = 0.005 + 1e-9;

export interface MatchedL0CreatedRow {
  engineRow: L0DraftRow;
  capturedRow: TranscriptRow;
}

function normalizeLane(lane: string): string {
  return lane.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
}

function timestampsMatch(expected: number, captured: number | null): boolean {
  return (
    captured !== null &&
    Number.isFinite(captured) &&
    Math.abs(expected - captured) <= L0_VISIBLE_TIMESTAMP_TOLERANCE_SECONDS
  );
}

function rowShapeMatches(expected: L0DraftRow, captured: TranscriptRow): boolean {
  return (
    normalizeLane(expected.lane) === normalizeLane(captured.speakerKey) &&
    timestampsMatch(expected.startSeconds, captured.startSeconds) &&
    timestampsMatch(expected.endSeconds, captured.endSeconds)
  );
}

function describeEngineRow(row: L0DraftRow): string {
  return `${row.id} (${row.lane} ${row.startSeconds.toFixed(3)}-${row.endSeconds.toFixed(3)})`;
}

function describeCapturedRow(row: TranscriptRow): string {
  const start = row.startSeconds === null ? '?' : row.startSeconds.toFixed(3);
  const end = row.endSeconds === null ? '?' : row.endSeconds.toFixed(3);
  return `${row.rowId} (${row.speakerKey} ${start}-${end})`;
}

/**
 * Joins each engine row to the visible row whose native annotation ID Helper
 * returned for it, then verifies the recaptured transcript independently:
 * exactly the created rows are visible, once each, on the engine lane, at the
 * engine timestamps, with the engine's final text. Receipts are never trusted
 * on their own.
 */
export function joinL0CreatedRows(
  engineRows: L0DraftRow[],
  created: L0CreatedRowMapping[],
  capturedRows: TranscriptRow[]
): MatchedL0CreatedRow[] {
  const fail = (problems: string[]): never => {
    throw new Error(`Could not verify Helper-created L0 rows without rewriting the transcript. ${problems.join(' ')}`);
  };

  const engineIds = new Set(engineRows.map(row => row.id));
  if (engineIds.size !== engineRows.length || engineRows.some(row => !row.id.trim())) {
    fail(['L0 rows contain duplicate or empty engine identities.']);
  }
  const annotationByEngineId = new Map<string, string>();
  const claimedAnnotations = new Set<string>();
  for (const mapping of created) {
    if (!engineIds.has(mapping.id) || !mapping.annotationId.trim()) {
      fail([`Unknown or empty Helper receipt identity: ${mapping.id} -> ${mapping.annotationId}.`]);
    }
    if (annotationByEngineId.has(mapping.id) || claimedAnnotations.has(mapping.annotationId)) {
      fail([`Duplicate Helper receipt: ${mapping.id} -> ${mapping.annotationId}.`]);
    }
    annotationByEngineId.set(mapping.id, mapping.annotationId);
    claimedAnnotations.add(mapping.annotationId);
  }
  const unmapped = engineRows.filter((row) => !annotationByEngineId.has(row.id));
  if (unmapped.length || created.length !== engineRows.length) {
    fail([`Helper returned ${created.length} receipt(s) for ${engineRows.length} L0 row(s).`,
      ...(unmapped.length ? [`Unmapped: ${unmapped.map(describeEngineRow).join(', ')}.`] : [])]);
  }

  const capturedById = new Map<string, TranscriptRow>();
  const duplicateCaptured = new Set<string>();
  for (const row of capturedRows) {
    if (capturedById.has(row.rowId)) duplicateCaptured.add(row.rowId);
    capturedById.set(row.rowId, row);
  }

  const problems: string[] = [];
  if (capturedRows.length < engineRows.length) {
    problems.push(`${engineRows.length - capturedRows.length} replaced L0 row(s) are missing from the visible transcript.`);
  } else if (capturedRows.length > engineRows.length) {
    problems.push(`${capturedRows.length - engineRows.length} unexpected visible transcript row(s) remain after replacement.`);
  }
  if (duplicateCaptured.size) {
    problems.push(`Duplicated visible rows: ${[...duplicateCaptured].join(', ')}.`);
  }

  const matched: MatchedL0CreatedRow[] = [];
  const missing: L0DraftRow[] = [];
  const shapeMismatch: L0DraftRow[] = [];
  const textMismatch: L0DraftRow[] = [];
  for (const engineRow of engineRows) {
    const capturedRow = capturedById.get(annotationByEngineId.get(engineRow.id)!);
    if (!capturedRow) missing.push(engineRow);
    else if (!rowShapeMatches(engineRow, capturedRow)) shapeMismatch.push(engineRow);
    else if (capturedRow.text !== engineRow.text) textMismatch.push(engineRow);
    else matched.push({ engineRow, capturedRow });
  }
  if (missing.length) problems.push(`Missing: ${missing.map(describeEngineRow).join(', ')}.`);
  if (shapeMismatch.length) problems.push(`Lane or timestamp mismatch: ${shapeMismatch.map(describeEngineRow).join(', ')}.`);
  if (textMismatch.length) problems.push(`Final text mismatch: ${textMismatch.map(describeEngineRow).join(', ')}.`);

  const unexpected = [...capturedById.values()].filter((row) => !claimedAnnotations.has(row.rowId));
  if (unexpected.length) problems.push(`Unexpected: ${unexpected.map(describeCapturedRow).join(', ')}.`);

  if (problems.length) fail(problems);
  return matched;
}
