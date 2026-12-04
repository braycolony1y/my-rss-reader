import test from 'node:test';
import assert from 'node:assert/strict';
import { stringifyArrayChunked, stringifyArrayParts } from '../src/smart/persistence/stringify-chunked.js';

test('chunked JSON matches native array serialization byte for byte', async () => {
  const rows = [undefined, () => {}, Symbol('ignored'), null, { f: undefined, nested: ['Cà Mau', '龍', '🦐', NaN] },
    { toJSON(key) { return { key, nested: { toJSON: innerKey => innerKey } }; } },
    { toJSON: () => undefined },
    { toJSON: () => 'line\n"quoted"' }
  ];
  rows.length = 12;
  rows[11] = { toJSON: key => key };
  const replaced = Object.assign([1], { toJSON: key => ({ key, replaced: true }) });
  for (const value of [rows, [], replaced]) {
    assert.equal(await stringifyArrayChunked(value, 2), JSON.stringify(value));
    assert.equal((await stringifyArrayParts(value)).join(''), JSON.stringify(value));
  }
});

test('chunked JSON yields between batches and keeps element order', async () => {
  let yielded = false;
  setImmediate(() => { yielded = true; });
  const rows = [{ toJSON: () => yielded }, { toJSON: () => yielded }];
  assert.equal(await stringifyArrayChunked(rows, 1), '[false,true]');
});
