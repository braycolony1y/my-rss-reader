import { createYielder } from '../../utils/yield-budget.js';

export async function stringifyArrayChunked(rows, every, yielder = createYielder()) {
  // A top-level toJSON can replace the entire array.
  if ('toJSON' in rows) return JSON.stringify(rows);

  const length = rows.length;
  const encoded = new Array(length);
  for (let index = 0; index < length; index++) {
    const pause = yielder.maybeYield('stringifyArrayRows', every != null && index > 0 && index % every === 0);
    if (pause) await pause;
    // JSON.stringify supplies the string index to the element's toJSON.
    const key = String(index);
    const entry = JSON.stringify({ __proto__: null, [key]: rows[index] });
    encoded[index] = entry === '{}' ? 'null' : entry.slice(key.length + 4, -1);
  }
  const pause = yielder.maybeYield('stringifyArrayRows');
  if (pause) await pause;
  const json = `[${encoded.join(',')}]`;
  yielder.observe('joinJsonArray');
  return json;
}
