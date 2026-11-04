import test from 'node:test';
import assert from 'node:assert/strict';
import { joinL0CreatedRows } from '../src/core/l0-created-row-matcher';
import type { L0CreatedRowMapping } from '../src/core/l0-replacement-bridge';
import type { L0DraftRow } from '@nominy/babel-inference-core/contracts';
import type { TranscriptRow } from '../src/core/types';

function engineRow(
  id: string,
  lane: string,
  startSeconds: number,
  endSeconds: number,
  text: string
): L0DraftRow {
  return { id, lane, startSeconds, endSeconds, text };
}

function capturedRow(
  rowId: string,
  speakerKey: string,
  startSeconds: number,
  endSeconds: number,
  text: string,
  index: number
): TranscriptRow {
  return { rowId, speakerKey, startSeconds, endSeconds, text, index };
}

function receipt(row: L0DraftRow, annotationId: string): L0CreatedRowMapping {
  return { id: row.id, annotationId, lane: row.lane, startSeconds: row.startSeconds, endSeconds: row.endSeconds };
}

test('joins populated rows by returned annotation ID and verifies lane, timestamps, and final text', () => {
  const expected = [engineRow('l0-1', ' Speaker   One ', 1, 2.5, 'Готовый текст.')];
  const captured = [capturedRow('ann-1', 'speaker one', 1, 2.5, 'Готовый текст.', 0)];
  const matched = joinL0CreatedRows(expected, [receipt(expected[0], 'ann-1')], captured);
  assert.equal(matched.length, 1);
  assert.equal(matched[0].engineRow, expected[0]);
  assert.equal(matched[0].capturedRow, captured[0]);
});

test('returns reordered visible rows in engine response order', () => {
  const expected = [
    engineRow('l0-1', 'speaker-1', 0, 1.5, 'Первый.'),
    engineRow('l0-2', 'speaker-2', 1.5, 3, 'Второй.')
  ];
  const captured = [
    capturedRow('ann-2', 'speaker-2', 1.5, 3, 'Второй.', 0),
    capturedRow('ann-1', 'speaker-1', 0, 1.5, 'Первый.', 1)
  ];
  const created = [receipt(expected[1], 'ann-2'), receipt(expected[0], 'ann-1')];
  assert.deepEqual(joinL0CreatedRows(expected, created, captured).map(({ capturedRow: row }) => row.rowId), ['ann-1', 'ann-2']);
});

test('accepts timestamps rounded to displayed hundredths of a second', () => {
  const expected = [engineRow('l0-rounded', 'speaker-1', 12.345, 18.675, 'Округлено.')];
  const captured = [capturedRow('ann-rounded', 'speaker-1', 12.35, 18.68, 'Округлено.', 0)];
  assert.equal(joinL0CreatedRows(expected, [receipt(expected[0], 'ann-rounded')], captured)[0].capturedRow.rowId, 'ann-rounded');
});

test('identical duplicate rows are joined unambiguously through their distinct annotation IDs', () => {
  const expected = [
    engineRow('l0-a', 'speaker-1', 4, 5, 'Повтор.'),
    engineRow('l0-b', 'speaker-1', 4, 5, 'Повтор.')
  ];
  const captured = [
    capturedRow('ann-b', 'speaker-1', 4, 5, 'Повтор.', 0),
    capturedRow('ann-a', 'speaker-1', 4, 5, 'Повтор.', 1)
  ];
  const matched = joinL0CreatedRows(expected, [receipt(expected[0], 'ann-a'), receipt(expected[1], 'ann-b')], captured);
  assert.deepEqual(matched.map(({ engineRow: row, capturedRow: visible }) => [row.id, visible.rowId]), [['l0-a', 'ann-a'], ['l0-b', 'ann-b']]);
});

test('rejects duplicate receipts for one engine row or one annotation', () => {
  const expected = [
    engineRow('l0-a', 'speaker-1', 4, 5, 'Повтор.'),
    engineRow('l0-b', 'speaker-1', 4, 5, 'Повтор.')
  ];
  const captured = [
    capturedRow('ann-a', 'speaker-1', 4, 5, 'Повтор.', 0),
    capturedRow('ann-b', 'speaker-1', 4, 5, 'Повтор.', 1)
  ];
  assert.throws(
    () => joinL0CreatedRows(expected, [receipt(expected[0], 'ann-a'), receipt(expected[1], 'ann-a')], captured),
    /Duplicate Helper receipt: l0-b -> ann-a/
  );
  assert.throws(
    () => joinL0CreatedRows(expected, [receipt(expected[0], 'ann-a'), receipt(expected[0], 'ann-b')], captured),
    /Duplicate Helper receipt: l0-a -> ann-b/
  );
});

test('rejects duplicate engine identities and receipts for unknown or empty annotation identities', () => {
  const expected = engineRow('l0-a', 'speaker-1', 4, 5, 'Повтор.');
  const captured = capturedRow('ann-a', 'speaker-1', 4, 5, 'Повтор.', 0);
  assert.throws(() => joinL0CreatedRows([expected, expected],
    [receipt(expected, 'ann-a'), receipt({ ...expected, id: 'l0-other' }, 'ann-b')],
    [captured, { ...captured, rowId: 'ann-b', index: 1 }]), /duplicate or empty engine identities/);
  assert.throws(() => joinL0CreatedRows([expected],
    [receipt({ ...expected, id: 'l0-other' }, 'ann-a')], [captured]), /Unknown or empty Helper receipt identity/);
  assert.throws(() => joinL0CreatedRows([expected], [receipt(expected, ' ')], [captured]),
    /Unknown or empty Helper receipt identity/);
});

test('rejects duplicated visible annotation rows', () => {
  const expected = [engineRow('l0-1', 'speaker-1', 0, 1, 'Первый.')];
  const captured = [
    capturedRow('ann-1', 'speaker-1', 0, 1, 'Первый.', 0),
    capturedRow('ann-1', 'speaker-1', 0, 1, 'Первый.', 1)
  ];
  assert.throws(
    () => joinL0CreatedRows(expected, [receipt(expected[0], 'ann-1')], captured),
    /1 unexpected visible transcript row\(s\).*Duplicated visible rows: ann-1/s
  );
});

test('rejects receipts that do not cover every engine row', () => {
  const expected = [
    engineRow('l0-1', 'speaker-1', 0, 1, 'Первый.'),
    engineRow('l0-2', 'speaker-2', 1, 2, 'Второй.')
  ];
  const captured = [capturedRow('ann-1', 'speaker-1', 0, 1, 'Первый.', 0)];
  assert.throws(
    () => joinL0CreatedRows(expected, [receipt(expected[0], 'ann-1')], captured),
    /Helper returned 1 receipt\(s\) for 2 L0 row\(s\).*Unmapped: l0-2/s
  );
});

test('reports a created annotation missing from the visible transcript', () => {
  const expected = [
    engineRow('l0-1', 'speaker-1', 0, 1, 'Первый.'),
    engineRow('l0-2', 'speaker-2', 1, 2, 'Второй.')
  ];
  const captured = [capturedRow('ann-1', 'speaker-1', 0, 1, 'Первый.', 0)];
  assert.throws(
    () => joinL0CreatedRows(expected, [receipt(expected[0], 'ann-1'), receipt(expected[1], 'ann-2')], captured),
    /1 replaced L0 row\(s\) are missing.*Missing: l0-2/s
  );
});

test('a stale capture without the created annotations is rejected even when its rows look identical', () => {
  const expected = [engineRow('l0-1', 'speaker-1', 0, 1, 'Первый.')];
  const stale = [capturedRow('original-row', 'speaker-1', 0, 1, 'Первый.', 0)];
  assert.throws(
    () => joinL0CreatedRows(expected, [receipt(expected[0], 'ann-1')], stale),
    /Missing: l0-1.*Unexpected: original-row/s
  );
});

test('reports lane or timestamp drift of the joined row', () => {
  const expected = [engineRow('l0-1', 'speaker-1', 0, 1, 'Первый.')];
  for (const captured of [
    capturedRow('ann-1', 'speaker-2', 0, 1, 'Первый.', 0),
    capturedRow('ann-1', 'speaker-1', 0.02, 1, 'Первый.', 0),
    capturedRow('ann-1', 'speaker-1', 0, null as unknown as number, 'Первый.', 0)
  ]) {
    assert.throws(
      () => joinL0CreatedRows(expected, [receipt(expected[0], 'ann-1')], [captured]),
      /Lane or timestamp mismatch: l0-1/
    );
  }
});

test('reports final text that Helper did not populate exactly', () => {
  const expected = [engineRow('l0-text', 'speaker-1', 2, 3, 'Финальный текст.')];
  const captured = [capturedRow('ann-text', 'speaker-1', 2, 3, '', 0)];
  assert.throws(() => joinL0CreatedRows(expected, [receipt(expected[0], 'ann-text')], captured), /Final text mismatch: l0-text/);
});

test('reports visible rows that Helper did not create', () => {
  const expected = [engineRow('l0-1', 'speaker-1', 0, 1, 'Первый.')];
  const captured = [
    capturedRow('ann-1', 'speaker-1', 0, 1, 'Первый.', 0),
    capturedRow('stale-row', 'speaker-2', 8, 9, 'Старый.', 1)
  ];
  assert.throws(
    () => joinL0CreatedRows(expected, [receipt(expected[0], 'ann-1')], captured),
    /1 unexpected visible transcript row\(s\).*Unexpected: stale-row/s
  );
});
