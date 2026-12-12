import test from 'node:test';
import assert from 'node:assert/strict';
import { diffTranscriptRows, isEditAnalyticsMessage, EDIT_ANALYTICS_MESSAGE_TYPE, type EditAnalyticsRow } from '../src/core/edit-analytics-protocol';

const row = (rowId: string, text: string, startSeconds: number | null = 0, endSeconds: number | null = 1, speakerKey = 'a'): EditAnalyticsRow =>
  ({ rowId, speakerKey, startSeconds, endSeconds, text });

test('edit analytics: a capture differs from the previous one by text, times, added and removed rows', () => {
  const before = [row('1', 'Да, ну'), row('2', 'кон-- конечно', 1, 2), row('3', 'пока', 2, 3)];
  assert.deepEqual(diffTranscriptRows(before, before), []);
  // One row retyped and retimed at once, one split into two (removed + added), one untouched.
  const after = [row('1', 'Да, ну', 0, 1), row('2', 'кон- конечно', 1, 2.5), row('4', 'по', 2, 2.4), row('5', 'ка', 2.4, 3)];
  assert.deepEqual(diffTranscriptRows(before, after), [
    { kind: 'row-text', rowId: '2', speakerKey: 'a', startSeconds: 1, endSeconds: 2.5, before: 'кон-- конечно', after: 'кон- конечно' },
    { kind: 'row-times', rowId: '2', speakerKey: 'a', text: 'кон- конечно', before: [1, 2], after: [1, 2.5] },
    { kind: 'row-added', row: row('4', 'по', 2, 2.4) },
    { kind: 'row-added', row: row('5', 'ка', 2.4, 3) },
    { kind: 'row-removed', row: row('3', 'пока', 2, 3) }
  ]);
  // Rows without times (null) that keep them are not a time change.
  assert.deepEqual(diffTranscriptRows([row('1', 'а', null, null)], [row('1', 'б', null, null)]).map(change => change.kind), ['row-text']);
});

test('edit analytics: only its own message shape is accepted by the background', () => {
  assert.equal(isEditAnalyticsMessage({ type: EDIT_ANALYTICS_MESSAGE_TYPE, events: [] }), true);
  for (const value of [null, 'x', { type: EDIT_ANALYTICS_MESSAGE_TYPE }, { type: 'other', events: [] }, { type: EDIT_ANALYTICS_MESSAGE_TYPE, events: {} }]) {
    assert.equal(isEditAnalyticsMessage(value), false);
  }
});
