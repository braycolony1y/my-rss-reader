import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { prepareSmartCandidates } from '../src/smart/refresh/candidates.js';
import { createSmartRefreshMetrics } from '../src/smart/refresh/metrics.js';
import { createYielder } from '../src/utils/yield-budget.js';
import { SMART_CLUSTER_VERSION } from '../src/smart/config.js';
import { EMBEDDING_CACHE_VERSION, EMBEDDING_MODEL } from '../src/smart/embeddings/config.js';
import { buildEmbeddingText } from '../src/smart/embeddings/index.js';
import { articleIdentity } from '../src/smart/prefilter/identity.js';
import { FILTER_VERSION } from '../src/smart/prefilter/policy.js';
import { rawAllowedDestinations } from '../src/ranking/destinations.js';
import { getArticleId, stableId } from '../src/smart/articles/identity.js';

const version = { smartClusteringAlgorithmVersion: SMART_CLUSTER_VERSION,
  smartEmbeddingIdentity: `${EMBEDDING_MODEL}:${EMBEDDING_CACHE_VERSION}` };

function fixture(values) {
  const metrics = createSmartRefreshMetrics();
  const get = async key => structuredClone(values[key]) ?? null;
  const context = {
    db: { get }, smartSources: [], getSettings: async () => ({}),
    setStatus: async () => {}, getProgress: () => ({}), notify: () => {},
    metrics, options: {}, isTargeted: false, helpers: {}, setAttemptedState() {}
  };
  return { context, metrics };
}

function article(title, link, pubDate, articleKey = link) {
  return { articleKey, title, link, pubDate, feedTitle: 'Fixture', domain: 'example.test',
    content: 'Report about Cà Mau and the 🪁 festival', smartCategory: 'news_world', language: 'en', region: 'foreign' };
}

function legacyContentHash(row) {
  return createHash('sha256').update(JSON.stringify({
    embedding: buildEmbeddingText(row), verification: [{ id: getArticleId(row), title: row.title,
      description: row.content.slice(0, 600), source: row.feedTitle, domain: row.domain,
      language: row.language, category: row.smartCategory, publishedAt: row.pubDate }],
    category: row.smartCategory, region: row.region
  })).digest('hex');
}

function legacySignature(candidates) {
  return stableId(candidates.map(row => [
    row.link, row.title, row.pubDate, row.contentHash, row.smartCategory, row.language, row.region
  ].join('|')).sort().join('\n'));
}

test('prepare yields within hydration and hashing without changing candidate or stored cluster order', async t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-12-01T12:00:00Z'));
  const log = t.mock.method(console, 'log', () => {});
  const now = new Date(Date.now()).toISOString();
  const lead = article('Đà Nẵng 🪁', 'https://example.test/b', now, 'shared-key');
  const member = article('Cà Mau', 'https://example.test/a', now, 'shared-key');
  const wrapper = article(lead.title, 'https://news.google.com/rss/articles/abc', now);
  const blocked = article('Blocked headline', 'https://example.test/blocked', now);
  const unseen = article('No record', 'https://example.test/c', now);
  const clusters = [
    { ...lead, clusterId: 'lead', relatedArticles: [member] },
    { ...wrapper, clusterId: 'wrapper' },
    { ...blocked, clusterId: 'blocked' },
    { ...unseen, clusterId: 'unseen' }
  ];
  const identity = articleIdentity(lead);
  const decisions = { news_world: { filterVersion: FILTER_VERSION, status: 'keep' } };
  const { context, metrics } = fixture({ ...version, smartClusters: clusters,
    blockedArticleKeywords: ['Blocked headline'],
    smartTopPrefilterState: { filterVersion: FILTER_VERSION, records: [{ identity, decisions, updatedAt: Date.now() }] },
    smartClusteringInputs: [
      { articleKey: 'shared-key', contentHash: legacyContentHash(lead) },
      { articleKey: 'removed', contentHash: 'old' }
    ]
  });

  const get = context.db.get;
  const corpusReads = [];
  context.db.get = (key, options) => {
    if (key === 'articles' || key === 'smartClusters') corpusReads.push([key, options]);
    return key === 'smartClusters' && options?.shared ? Promise.resolve(clusters) : get(key);
  };
  const yielder = createYielder({ budgetMs: 0 });
  const checkpoints = new Set(['hydrateStoredClusters', 'filterClusters', 'computeContentHash', 'hashSignature']);
  const maybeYield = yielder.maybeYield;
  yielder.maybeYield = (label, force) => {
    if (!checkpoints.delete(label)) return maybeYield(label, force);
    let immediateRan = false;
    setImmediate(() => {
      if (label === 'hydrateStoredClusters') assert.equal(clusters[0].smartTopPrefilterKey, undefined);
      immediateRan = true;
    });
    return maybeYield(label, force).then(() => assert.equal(immediateRan, true, label));
  };

  const result = await prepareSmartCandidates(context, yielder);
  assert.deepEqual(corpusReads, ['articles', 'smartClusters'].map(key =>
    [key, { type: 'json', shared: true, chunked: true }]));
  assert.equal(checkpoints.size, 0);
  assert.equal(clusters[0].smartTopPrefilterKey, undefined, 'hydration leaves the shared cluster untouched');
  assert.equal(member.smartTopPrefilterKey, undefined, 'hydration leaves shared members untouched');
  assert.notEqual(result.existingClusters[0].relatedArticles[0], member);
  assert.deepEqual(result.candidates.map(row => row.link), [lead.link, member.link, unseen.link]);
  assert.deepEqual(result.candidates.map(row => row.contentHash), [lead, member, unseen].map(legacyContentHash));
  assert.deepEqual(result.candidates.map(row => row._status), ['UNCHANGED', 'MODIFIED', 'NEW']);
  assert.equal(metrics.removedArticles, 1);
  assert.equal(result.currentSignature, legacySignature(result.candidates));

  const stamped = { ...clusters[0], smartTopPrefilterKey: identity.key,
    smartTopPrefilterSections: rawAllowedDestinations(lead, []), smartTopPrefilter: decisions };
  assert.equal(JSON.stringify(result.existingClusters), JSON.stringify([stamped, ...clusters.slice(1)]));
  assert.equal(result.storyIdRetentionClusters, result.existingClusters);
  const steps = log.mock.calls.map(call => call.arguments[0]).filter(line => line.startsWith('[SMART PREPARE STEPS]'));
  assert.equal(steps.length, 1);
  assert.match(steps[0], /readClusters=.*hydrateClusters=.*survivingClusters=.*previousInputs=.*hashCandidates=.*candidateSignature=.*longestSync=\w+:[\d.]+ms$/);
});

test('signature merge preserves native string ordering across runs and does not reorder candidates', async t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-12-01T12:00:00Z'));
  const now = new Date(Date.now()).toISOString();
  const prefixes = ['é', 'e\u0301', '🪁', '頁', 'a', 'Z'];
  const clusters = Array.from({ length: 4103 }, (_, index) => ({
    ...article(prefixes[index % prefixes.length], `https://example.test/${prefixes[index % prefixes.length]}/${(index * 37) % 4103}`, now),
    clusterId: String(index)
  }));
  const { context } = fixture({ ...version, smartClusters: clusters });
  const result = await prepareSmartCandidates(context);
  assert.deepEqual(result.candidates.map(row => row.link), clusters.map(row => row.link));
  assert.equal(result.currentSignature, legacySignature(result.candidates));
});
