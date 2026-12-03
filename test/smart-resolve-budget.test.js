import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createYielder } from '../src/utils/yield-budget.js';
import { createVectorStore } from '../src/ranking/vector-store.js';
import { mergeIncrementalEmbeddingCache } from '../src/smart/embeddings/incremental-cache.js';

test('the yielder gives I/O a turn only at a budget boundary and records work', async () => {
  const idle = createYielder({ budgetMs: Infinity });
  const exhausted = createYielder({ budgetMs: 0 });
  let ran = false;
  setImmediate(() => { ran = true; });
  assert.equal(idle.maybeYield('withinBudget'), undefined);
  assert.equal(ran, false);
  await exhausted.maybeYield('atBudget');
  assert.equal(ran, true);
  assert.equal(exhausted.longest.label, 'atBudget');
  assert.ok(exhausted.longest.ms > 0);
});

test('worker vector warming preserves indexed and legacy reads across batches', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'smart-vector-budget-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'vectors.json');
  const encode = values => Buffer.from(new Float32Array(values).buffer).toString('base64');
  const articles = Array.from({ length: 140 }, (_, i) => ({ key: `article-${i}` }));
  await writeFile(file, JSON.stringify(Object.fromEntries(articles.map(({ key }) => [key, encode([3, 4])]))));
  const legacy = createVectorStore({ file, keyOf: article => article.key, enabled: true });
  await legacy.warmAsync(articles, createYielder({ budgetMs: 0 }));
  assert.equal(legacy.stats().vectors, 140);
  assert.deepEqual(legacy.get(articles[139]), Float32Array.of(0.6, 0.8));

  const override = articles[0];
  await mergeIncrementalEmbeddingCache(file, { [override.key]: encode([0, 2]) });
  const indexed = createVectorStore({ file, keyOf: article => article.key, enabled: true });
  await indexed.warm([override, articles[139], { key: 'absent' }]);
  assert.deepEqual(indexed.get(override), Float32Array.of(0, 1));
  assert.deepEqual(indexed.get(articles[139]), Float32Array.of(0.6, 0.8));
  assert.equal(indexed.stats().misses, 1);
});
