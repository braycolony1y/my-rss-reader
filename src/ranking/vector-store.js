// Read-only, lazily warmed access to the existing multilingual-e5-small vectors that the
// clustering already computed and persisted (smart-embeddings-worker.json plus its incremental
// parts). Ranking never computes embeddings itself; a missing vector simply means the ranker
// runs with its e5 features neutral for that story (see score.js).
import { EMBEDDING_CACHE_FILE } from '../smart/embeddings/config.js';
import { embeddingCacheKey } from '../smart/embeddings/index.js';
import { unit } from './features.js';
import { loadRankingVectorSubset } from './vector-cache.js';
import { createYielder } from '../utils/yield-budget.js';

const MAX_VECTORS = 20000;
const MISS_TTL_MS = 5 * 60000;

function decode(encoded) {
  const buf = Buffer.from(String(encoded), 'base64');
  return unit(new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)));
}

/**
 * The default store is inert (no vectors, no disk access) when RANKING_VECTORS=off and under
 * `node --test`, so unit tests never read the real 300 MB cache; tests that need vectors inject
 * `load` explicitly.
 */
function defaultEnabled() {
  return !/^(0|off|false)$/i.test(process.env.RANKING_VECTORS || '') && !process.env.NODE_TEST_CONTEXT;
}

/**
 * @param {object} [options]
 * @param {string} [options.file]  embedding cache file
 * @param {Function} [options.load] (file, keys:Set, importEntries) => Promise, defaults to the incremental cache reader (an injected loader is always enabled)
 * @param {Function} [options.keyOf] article -> cache key
 * @param {Function} [options.now]
 * @param {boolean} [options.enabled] false = never load anything
 */
export function createVectorStore({ file = EMBEDDING_CACHE_FILE, load, keyOf = embeddingCacheKey, now = Date.now, enabled = load ? true : defaultEnabled() } = {}) {
  const vectors = new Map();      // key -> Float32Array (unit)
  const misses = new Map();       // key -> time of the last failed lookup
  const keys = new WeakMap();     // article object -> key
  let inflight = null, queued = null, revision = 0;

  const key = article => { let k = keys.get(article); if (!k) { k = keyOf(article); keys.set(article, k); } return k; };

  async function fill(wanted) {
    const found = new Set();
    const importEntry = (k, encoded) => { vectors.set(k, decode(encoded)); found.add(k); };
    try {
      if (load) {
        await load(file, wanted, entries => {
          for (const [k, encoded] of Object.entries(entries)) importEntry(k, encoded);
        });
      } else {
        await loadRankingVectorSubset(file, wanted, importEntry);
      }
    } catch (error) { if (error?.code !== 'ENOENT') console.warn('[RANKING] Could not read embedding vectors:', error.message); }
    const yielder = createYielder();
    const t = now();
    for (const k of wanted) {
      if (!found.has(k)) misses.set(k, t);
      const pause = yielder.maybeYield('markMissingVectors');
      if (pause) await pause;
    }
    while (vectors.size > MAX_VECTORS) vectors.delete(vectors.keys().next().value);
    while (misses.size > MAX_VECTORS) misses.delete(misses.keys().next().value);
    if (found.size) revision++;
  }

  function warmWanted(wanted) {
    if (!wanted.size) return inflight;
    if (inflight) { queued ||= new Set(); for (const k of wanted) queued.add(k); return inflight; }
    const run = async wantedKeys => {
      await fill(wantedKeys);
      if (queued) {
        // Drop what the load that just finished already resolved (found or missed), so a
        // concurrent warm() for the same articles never triggers a second base-file scan.
        const next = queued, t2 = now(); queued = null;
        for (const k of next) if (vectors.has(k) || misses.get(k) > t2 - MISS_TTL_MS) next.delete(k);
        if (next.size) await run(next);
      }
    };
    inflight = run(wanted).finally(() => { inflight = null; });
    return inflight;
  }

  const needsVector = (k, t) => !vectors.has(k) && !(misses.get(k) > t - MISS_TTL_MS);

  return {
    /** Vector of an article or null. Synchronous; never touches the disk. */
    get(article) { return vectors.get(key(article)) || null; },
    /** Bumps whenever new vectors become available, so cached rankings can be invalidated. */
    get revision() { return revision; },
    /**
     * Ensure vectors for these articles are loaded (single flight, resumable). Resolves when the
     * load that covers them finished; callers may race it against a timeout and rank degraded.
     */
    warm(articles) {
      if (!enabled) return null;
      const t = now(), wanted = new Set();
      for (const a of articles) {
        const k = key(a);
        if (needsVector(k, t)) wanted.add(k);
      }
      return warmWanted(wanted);
    },
    async warmAsync(articles, yielder = createYielder()) {
      if (!enabled) return;
      const t = now(), wanted = new Set();
      for (const article of articles) {
        const k = key(article);
        if (needsVector(k, t)) wanted.add(k);
        const pause = yielder.maybeYield('computeVectorKeys');
        if (pause) await pause;
      }
      const loading = warmWanted(wanted);
      yielder.observe('queueVectorLoad');
      try { await loading; }
      finally { yielder.reset(); }
    },
    stats() { return { vectors: vectors.size, misses: misses.size, loading: Boolean(inflight), revision }; }
  };
}

let shared = null;
/** Process-wide store shared by the ranker and the cluster resolver, so vectors loaded once serve both. */
export function getSharedVectorStore() { return shared ||= createVectorStore(); }
export function resetSharedVectorStore() { shared = null; }
