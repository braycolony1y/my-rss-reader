export async function stringifyArrayChunked(rows, every = 200) {
  // A top-level toJSON can replace the entire array.
  if ('toJSON' in rows) return JSON.stringify(rows);

  const length = rows.length;
  const encoded = new Array(length);
  for (let index = 0; index < length; index++) {
    if (index > 0 && index % every === 0) await new Promise(resolve => setImmediate(resolve));
    // JSON.stringify supplies the string index to the element's toJSON.
    const key = String(index);
    const entry = JSON.stringify({ __proto__: null, [key]: rows[index] });
    encoded[index] = entry === '{}' ? 'null' : entry.slice(key.length + 4, -1);
  }
  return `[${encoded.join(',')}]`;
}
