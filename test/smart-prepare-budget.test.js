import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { prepareSmartCandidates } from '../src/smart/refresh/candidates.js';
import { createSmartRefreshMetrics } from '../src/smart/refresh/metrics.js';
import { createYielder } from '../src/utils/yield-budget.js';
import { SMART_CLUSTER_VERSION } from '../src/smart/config.js';
import { EMBEDDING_CACHE_VERSION, EMBEDDING_MODEL } from '../src/smart/embeddings/config.js';
import { buildEmbeddingText, embeddingCacheKey } from '../src/smart/embeddings/index.js';
import { articleIdentity } from '../src/smart/prefilter/identity.js';
import { FILTER_VERSION } from '../src/smart/prefilter/policy.js';
import { rawAllowedDestinations } from '../src/ranking/destinations.js';
import { getArticleId, stableId } from '../src/smart/articles/identity.js';
import { normalizeArticle } from '../src/smart/articles/normalize.js';
import { detectArticleLanguage } from '../src/smart/articles/language.js';
import { buildPublicationClusterSnapshot } from '../src/smart/clustering/publication-snapshot.js';
import { getSmartDestinationPartition } from '../src/smart/clustering/similarity.js';
import { buildSmartApiView } from '../src/ranking/story-candidates.js';
import { sectionOf } from '../src/ranking/classic.js';
import { runSynchronously } from '../src/utils/yield-budget.js';
import { SMART_SOURCES } from '../smart-sources.js';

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

const techmeme = SMART_SOURCES.find(source => source.title === 'Techmeme');
const mendezTitle = 'The startup announced a new AI chip (Carlos Méndez/Reuters)';

test('existing mixed Smart clusters allow snapshot reuse and only corrections across regions trigger repartitioning', async t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-12-01T12:00:00Z'));
  const pubDate = new Date(Date.now()).toISOString();
  const row = (link, smartCategory = 'news_vietnam') => ({ ...article('Warren Buffett coverage', link, pubDate),
    smartCategory, languageSource: 'detected', region: smartCategory.endsWith('_global') ? 'foreign' : 'vietnam' });
  const sameRegion = { ...row('https://example.vn/news'), clusterId: 'same-region',
    relatedArticles: [row('https://example.vn/finance', 'finance_vietnam')] };
  const mixedRegions = { ...row('https://example.test/global', 'news_global'), clusterId: 'mixed-regions',
    relatedArticles: [row('https://example.vn/global-coverage')] };
  const values = { ...version, smartClusters: [sameRegion, mixedRegions] };
  const { context } = fixture(values);

  const initial = await prepareSmartCandidates(context);
  assert.deepEqual(initial.repartitionedClusters, new Set());
  assert.deepEqual(initial.existingClusters, values.smartClusters);
  values.smartCandidateSignature = initial.currentSignature;
  values.smartAiConfig = initial.aiConfiguration;
  assert.equal((await prepareSmartCandidates(context)).outcome?.skipped, true);

  const misclassified = { ...row('https://example.test/legacy'), title: 'The market opened', content: '',
    languageSource: undefined, language: 'vi' };
  const localCorrection = { ...row('https://example.vn/legacy'), title: misclassified.title, content: '',
    languageSource: undefined, language: 'vi' };
  const techCorrection = { ...row('https://techmeme.com/chips', 'tech'), feedUrl: techmeme.url };
  context.configuredSources = [techmeme];
  values.smartClusters.push(
    { ...misclassified, clusterId: 'newly-mixed', relatedArticles: [row('https://example.vn/market-coverage')] },
    { ...localCorrection, clusterId: 'language-only', relatedArticles: [row('https://example.test/market', 'news_global')] },
    { ...techCorrection, clusterId: 'now-same-region', relatedArticles: [row('https://example.test/chips', 'news_global')] });
  const corrected = await prepareSmartCandidates(context);
  assert.deepEqual(corrected.repartitionedClusters, new Set([misclassified.link]));
  assert.equal(corrected.existingClusters.find(row => row.link === localCorrection.link).language, 'en');
  assert.equal(corrected.existingClusters.find(row => row.link === techCorrection.link).region, 'foreign');
});

test('retained Smart raw rows infer their section from content and use publisher region', async t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-12-01T12:00:00Z'));
  const pubDate = new Date(Date.now()).toISOString();
  const bbc = { title: 'Executive linked to Megaspeed charged with diverting Nvidia chips',
    link: 'https://bbc.com/chips', pubDate, smartCategory: 'news_global', feedCategory: 'news_global', language: 'en' };
  const finance = { ...bbc, title: 'The market opened higher', link: 'https://example.test/markets',
    smartCategory: 'news_vietnam', feedCategory: 'news_vietnam', language: 'vi', region: 'vietnam' };
  const localSource = { title: 'Local outlet', url: 'https://local.test/feed', region: 'vietnam', category: 'news_vietnam' };
  const local = { ...finance, link: 'https://local.test/markets', feedUrl: localSource.url };
  const values = { ...version, smartRawArticles: [bbc, finance, local] };
  const { context } = fixture(values);
  context.isTargeted = true;
  context.targetCategory = 'tech';
  context.configuredSources = [localSource, { title: 'BBC', url: 'https://bbc.com/rss', region: 'foreign' }];
  context.db.put = async (key, value) => { values[key] = JSON.parse(value); };

  const prepared = await prepareSmartCandidates(context);
  const destinations = new Map(prepared.candidates.map(row => [row.link, [row.smartCategory, row.region, row.language]]));
  assert.deepEqual(destinations, new Map([
    [bbc.link, ['tech', 'foreign', 'en']],
    [finance.link, ['finance_global', 'foreign', 'en']],
    [local.link, ['finance_vietnam', 'vietnam', 'en']]
  ]));
});

test('Smart language recognizes mostly accented Vietnamese titles on non-Vietnamese publishers', () => {
  for (const title of ['Máy pha cà phê', 'Cây hoa màu tím']) {
    const row = { title, link: 'https://www.reddit.com/r/vozforums/comments/fixture/',
      feedUrl: 'https://www.reddit.com/r/vozforums/.rss', content: '' };
    assert.equal(detectArticleLanguage(row), 'vi', title);
    assert.equal(detectArticleLanguage({ ...row, title: title.normalize('NFD') }), 'vi', title);
    assert.equal(normalizeArticle(row).smartCategory, 'news_vietnam', title);
  }
});

test('Smart language detects short Vietnamese headlines and ignores shared accents or a name in English', () => {
  for (const title of ['Đổi mới', 'Giá vàng', 'Xin chào', 'Sáng nay', 'AI ở Mỹ', 'Mùa hè']) {
    assert.equal(detectArticleLanguage({ title }), 'vi', title);
    assert.equal(detectArticleLanguage({ title: title.normalize('NFD') }), 'vi', title);
  }
  for (const title of [mendezTitle, 'Pokémon on Switch', 'Poincaré and the rise of AI', 'Café déjà vu', 'Café in São João',
    'The smooth 4D Poincaré conjecture is false',
    'Microcontrôland: A fictional country simulated by 7 ESP32 microcontrollers',
    'This Nintendo Switch 2 controller is a treat for Pokémon Pokopia fans',
    "L'Oréal cuts selective roles at three U.S. luxury beauty brands, Bloomberg reports",
    'NYC pied-à-terre tax: The biggest bills and taxpayers']) {
    assert.equal(detectArticleLanguage({ title }), 'en', title);
    assert.equal(detectArticleLanguage({ title: title.normalize('NFD') }), 'en', title);
  }
  assert.equal(detectArticleLanguage({ title: 'Phạm Nhật Vượng leads expansion',
    content: 'The founder of the company said it will build a factory in the United States to meet demand for electric vehicles.' }), 'en');
  const article = normalizeArticle({ link: 'https://reuters.com/tech/chip', title: mendezTitle }, techmeme);
  assert.equal(article.language, 'en');
  assert.equal(article.region, 'foreign');
  assert.equal(normalizeArticle(article).region, 'foreign');
  const explicit = normalizeArticle({ ...article, language: undefined, lang: 'vi-VN' });
  assert.equal(normalizeArticle(explicit).language, 'vi');
  assert.equal(normalizeArticle(explicit).languageSource, 'feed');
  assert.equal(getSmartDestinationPartition(explicit), 'tech_global');
  assert.equal(sectionOf(explicit), 'tech_global');
});

test('Smart refresh republishes legacy tech rows with corrected metadata and reusable cache keys', async t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-12-01T12:00:00Z'));
  const pubDate = new Date(Date.now()).toISOString();
  const link = 'https://reuters.com/tech/chip';
  const legacy = { articleKey: link, clusterId: 'legacy-story', title: mendezTitle, link, pubDate,
    feedTitle: 'Techmeme', feedUrl: 'https://techmeme.com/feed.xml', feedCategory: 'tech',
    smartCategory: 'tech', language: 'vi', region: '', domain: 'reuters.com', content: '' };
  const archived = { ...legacy, articleKey: `${link}-archived`, link: `${link}-archived`, clusterId: 'archived-story',
    pubDate: new Date(Date.now() - 4 * 86400000).toISOString() };
  const scoped = { ...legacy, title: 'New chip announced', link: 'https://news.google.com/rss/articles/vn',
    feedUrl: 'https://news.google.com/rss/search?q=site%3Agenk.vn+when%3A2d&hl=en-US', language: 'vi' };
  const generalUs = 'https://news.google.com/rss/search?q=chips&gl=US';
  const generalVn = 'https://news.google.com/rss/search?q=chips&gl=VN';
  const genk = SMART_SOURCES.find(source => source.title === 'GenK');
  assert.equal(genk.region, 'vietnam');
  const vietnamPublisher = { ...scoped, title: 'Chip factory opens', link: 'https://genk.vn/chip', feedUrl: generalUs };
  const foreignPublisher = { ...scoped, title: 'Công nghệ mới', link: 'https://www.theverge.com/chip', feedUrl: generalVn, region: 'vietnam' };
  const namedPublisher = { ...scoped, title: 'New processor announced - GenK', link: 'https://news.google.com/rss/articles/named', feedUrl: generalUs };
  const unknownPublisher = { ...scoped, title: 'Sáng nay', link: 'https://unknown.test/chip', feedUrl: generalUs, region: 'foreign' };
  const { context } = fixture({ ...version, smartClusters: [legacy, archived],
    articles: [scoped, vietnamPublisher, foreignPublisher, namedPublisher, unknownPublisher],
    smartClusteringInputs: [{ articleKey: link, contentHash: legacyContentHash(legacy) }] });
  context.configuredSources = [techmeme, genk, SMART_SOURCES.find(source => source.title === 'The Verge'),
    { title: 'Google US', domain: 'news.google.com', category: 'tech', url: generalUs, region: 'foreign' },
    { title: 'Google VN', domain: 'news.google.com', category: 'tech', url: generalVn, region: 'vietnam' }];

  const prepared = await prepareSmartCandidates(context);
  const corrected = prepared.candidates.find(article => article.link === link);
  assert.equal(corrected.language, 'en');
  assert.equal(corrected.region, 'foreign');
  assert.equal(corrected._status, 'MODIFIED');
  assert.equal(prepared.clusterVersionChanged, false);
  assert.equal(embeddingCacheKey(corrected), embeddingCacheKey(legacy));
  assert.equal(articleIdentity(corrected).key, articleIdentity(legacy).key);
  const partition = row => getSmartDestinationPartition(prepared.candidates.find(article => article.link === row.link));
  for (const row of [scoped, vietnamPublisher, namedPublisher, unknownPublisher]) assert.equal(partition(row), 'tech_vietnam', row.link);
  assert.equal(partition(foreignPublisher), 'tech_global');
  const googleSources = context.configuredSources.slice(-2);
  assert.deepEqual(rawAllowedDestinations(prepared.candidates.find(row => row.link === vietnamPublisher.link), googleSources), ['tech_vietnam']);
  assert.deepEqual(rawAllowedDestinations(prepared.candidates.find(row => row.link === foreignPublisher.link), googleSources), ['tech_global']);
  assert.deepEqual(rawAllowedDestinations({ ...scoped, feedUrl: generalUs }, googleSources), []);

  const { clusters } = buildPublicationClusterSnapshot({ ...prepared,
    autoMergedClusters: prepared.candidates.map(article => ({ articles: [article] })), reviewedClusters: [], reviewGroups: [] });
  const global = runSynchronously(buildSmartApiView(clusters, 'tech', 'global'));
  assert.equal(global.find(article => article.link === link).clusterId, legacy.clusterId);
  assert.equal(global.find(article => article.link === archived.link).language, 'en');
  assert.equal(runSynchronously(buildSmartApiView(clusters, 'tech', 'vietnam')).some(article => article.link === link), false);
});
