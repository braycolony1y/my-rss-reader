import { createYielder } from '../../utils/yield-budget.js';
import { measureLoopStage, recordLoopStage } from '../../observability/loop-gap.js';

function encodeArrayRow(rows, index) {
  // JSON.stringify supplies the string index to the element's toJSON.
  const key = String(index);
  const entry = JSON.stringify({ __proto__: null, [key]: rows[index] });
  return entry === '{}' ? 'null' : entry.slice(key.length + 4, -1);
}

export async function stringifyArrayChunked(rows, every, yielder = createYielder()) {
  // A top-level toJSON can replace the entire array.
  if ('toJSON' in rows) return measureLoopStage('smart.array-stringify', () => JSON.stringify(rows));

  const length = rows.length;
  const encoded = new Array(length);
  let started = performance.now();
  for (let index = 0; index < length; index++) {
    const pause = yielder.maybeYield('stringifyArrayRows', every != null && index > 0 && index % every === 0);
    if (pause) {
      recordLoopStage('smart.array-stringify', started);
      await pause;
      started = performance.now();
    }
    encoded[index] = encodeArrayRow(rows, index);
  }
  const pause = yielder.maybeYield('stringifyArrayRows');
  recordLoopStage('smart.array-stringify', started);
  if (pause) await pause;
  const json = measureLoopStage('smart.array-join', () => `[${encoded.join(',')}]`);
  yielder.observe('joinJsonArray');
  return json;
}

export async function stringifyArrayParts(rows, yielder = createYielder()) {
  if ('toJSON' in rows) return [JSON.stringify(rows)];
  const parts = ['['];
  const length = rows.length;
  let batch = [], chars = 0;
  for (let index = 0; index < length; index++) {
    const row = encodeArrayRow(rows, index);
    if (index) batch.push(',');
    batch.push(row);
    chars += row.length + 1;
    if (chars >= 256 * 1024) {
      parts.push(batch.join(''));
      batch = [];
      chars = 0;
    }
    const pause = yielder.maybeYield('stringifyArrayRows');
    if (pause) await pause;
  }
  parts.push(batch.join(''), ']');
  return parts;
}
