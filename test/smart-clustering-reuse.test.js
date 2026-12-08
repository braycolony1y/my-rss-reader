import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getArticleId, embeddingCacheKey, buildEmbeddingText, importEmbeddingCache, prepareEmbeddings,
  prepareIncrementalReviewGroups, integrateIncrementalReviews,
  runIncrementalHnswClustering
} from '../smart-news.js';
import { EMBEDDING_MODEL, EMBEDDING_CACHE_VERSION } from '../src/smart/embeddings/config.js';
import { createHash } from 'node:crypto';
import { buildPublicationClusterSnapshot } from '../src/smart/clustering/publication-snapshot.js';
import { resolveAmbiguousGroups } from '../src/smart/clustering/resolver.js';
import { hanoiCoverage } from './helpers/smart-bridge-fixture.js';
const makeArticle = n => ({ articleKey: `https://fixture${n}.test/story`, link: `https://fixture${n}.test/story`,
  title: 'NASA launches Artemis rocket from Kennedy Space Center', content: 'NASA launched the Artemis rocket from Kennedy Space Center on Monday.',
  pubDate: new Date().toISOString(), language: 'en', smartCategory: 'tech', _status: 'UNCHANGED',
  _vec: Float32Array.from({length:384}, (_, i) => i === 0 ? 1 : 0) });
test('I embedding identity uses normalized input and actual configured model', async () => {
  const article = makeArticle(1);
  assert.equal(embeddingCacheKey(article), embeddingCacheKey({...article, pubDate:'2001-01-01', contentHash:'changed-metadata'}));
  assert.notEqual(embeddingCacheKey(article), embeddingCacheKey({...article, content:'new input'}));
  const old = process.env.SMART_EMBEDDING_MODEL;
  process.env.SMART_EMBEDDING_MODEL = 'fixture/model-B';
  try {
    const otherConfig = await import('../src/smart/embeddings/config.js?model-identity-fixture');
    assert.equal(otherConfig.EMBEDDING_MODEL, 'fixture/model-B');
    const expected = createHash('sha256').update([EMBEDDING_MODEL, EMBEDDING_CACHE_VERSION, buildEmbeddingText(article)].join('\n')).digest('hex');
    assert.equal(embeddingCacheKey(article), expected);
    const changed = createHash('sha256').update([otherConfig.EMBEDDING_MODEL, EMBEDDING_CACHE_VERSION, buildEmbeddingText(article)].join('\n')).digest('hex');
    assert.notEqual(expected, changed);
  }
  finally { if (old === undefined) delete process.env.SMART_EMBEDDING_MODEL; else process.env.SMART_EMBEDDING_MODEL = old; }
  const vector = new Float32Array([1, 0]);
  importEmbeddingCache({[embeddingCacheKey(article)]:Buffer.from(vector.buffer).toString('base64')});
  let stats;
  const duplicate = { ...article, link: 'https://fixture.test/duplicate' };
  const timing = await prepareEmbeddings([article, duplicate], value => {stats=value;});
  assert.equal(stats.embeddingsGenerated, 0); assert.equal(stats.embeddingsReused, 2);
  assert.deepEqual([...article._vec], [1,0]); assert.match(buildEmbeddingText(article), /^query:/);
  assert.equal(duplicate._vec, article._vec);
  assert.ok(timing.workerDelayMs >= Math.floor(timing.longestSync.ms));
});
test('C/D real incremental HNSW attaches one obvious duplicate to six articles without AI review', async () => {
  const old = Array.from({length:6}, (_, i) => makeArticle(i));
  const incoming = {...makeArticle(6), _status:'NEW'};
  const result = await runIncrementalHnswClustering([...old, incoming], [{clusterId:'existing', ...old[0], relatedArticles:old.slice(1)}]);
  assert.equal(result.ambiguousGroups.length, 0);
  assert.equal(result.autoMergedClusters.length, 1);
  assert.equal(result.autoMergedClusters[0].articles.length, 7);
  assert.equal(result.metrics.existingMembershipsReused, 6);
  console.log('INCREMENTAL_ACCEPTANCE_COUNTS', JSON.stringify({...result.metrics, aiCalls:0, fullGroupRepartitions:0}));
});
test('E minimal pair review preserves existing six-member event for both match and nonmatch', () => {
  const old = Array.from({length:6}, (_, i) => makeArticle(i)), incoming = {...makeArticle(7),_status:'NEW'};
  const automatic = [{id:'old', established:true, articles:old}, {id:'new',articles:[incoming]}];
  const requests = prepareIncrementalReviewGroups([{articles:[...old,incoming]}], automatic);
  assert.equal(requests[0].articles.length,2); assert.equal(requests[0].fullRepartition,false);
  const positive = integrateIncrementalReviews(automatic, [{articles:requests[0].articles}], requests);
  assert.equal(positive.length,1); assert.equal(positive[0].articles.length,7);
  const negative = integrateIncrementalReviews(automatic, requests[0].articles.map(a=>({articles:[a]})), requests);
  assert.deepEqual(negative.map(g=>g.articles.length),[6,1]);
});
test('F bridge between two established events includes only affected groups', () => {
  const a = [makeArticle(1),makeArticle(2)], b=[makeArticle(3),makeArticle(4)], newcomer=makeArticle(5), unrelated=makeArticle(6);
  const automatic=[{established:true,articles:a},{established:true,articles:b},{articles:[newcomer]},{articles:[unrelated]}];
  const groups=prepareIncrementalReviewGroups([{articles:[a[0],b[0],newcomer]}],automatic);
  assert.equal(groups[0].fullRepartition,true); assert.equal(groups[0].articles.length,5);
  assert.ok(!groups[0].articles.includes(unrelated));
});

const storedCluster = (id, articles) => ({ ...articles[0], clusterId: id, relatedArticles: articles.slice(1) });
const coverageSizes = groups => groups.map(group => group.articles.length).sort((a, b) => a - b);

test('HNSW rejects a roundup representative as sole support for merging two stories in either arrival order', async () => {
  const { gas, fraud, roundup } = hanoiCoverage(0.948);
  for (const first of [gas, fraud]) {
    const stored = storedCluster('first', [roundup, ...first]);
    const incoming = (first === gas ? fraud : gas).map(article => ({ ...article, _status: 'NEW' }));
    const articles = [roundup, ...first, ...incoming];
    const { autoMergedClusters, ambiguousGroups } = await runIncrementalHnswClustering(articles, [stored]);
    assert.deepEqual(coverageSizes(autoMergedClusters), [2, 3]);
    assert.ok(ambiguousGroups.length, 'the roundup links still reach review');
    const reviewGroups = prepareIncrementalReviewGroups(ambiguousGroups, autoMergedClusters);
    const { clusters } = resolveAmbiguousGroups(reviewGroups);
    assert.deepEqual(coverageSizes(integrateIncrementalReviews(autoMergedClusters, clusters, reviewGroups)), [2, 3]);
  }
});

test('an unchanged stored Hanoi cluster splits, publishes each article once and stays split', async () => {
  const { gas, fraud, roundup } = hanoiCoverage();
  const articles = [...gas, ...fraud, roundup];
  const stored = storedCluster('1kyz06w', articles);
  const publish = async existingClusters => {
    const result = await runIncrementalHnswClustering(articles, existingClusters);
    const reviewGroups = prepareIncrementalReviewGroups(result.ambiguousGroups, result.autoMergedClusters);
    const { clusters } = resolveAmbiguousGroups(reviewGroups);
    const snapshot = buildPublicationClusterSnapshot({
      candidates: articles, autoMergedClusters: result.autoMergedClusters, reviewedClusters: clusters, reviewGroups,
      existingClusters, storyIdRetentionClusters: existingClusters
    });
    assert.equal(result.metrics.existingMembershipsReused, articles.length);
    const published = snapshot.clusters.flatMap(cluster => [cluster, ...cluster.relatedArticles]);
    assert.deepEqual(published.map(row => row.link).sort(), articles.map(row => row.link).sort());
    assert.ok(published.every(row => !row._vec));
    return snapshot.clusters;
  };
  const split = await publish([stored]);
  assert.equal(split.length, 2);
  assert.equal(new Set(split.map(cluster => cluster.clusterId)).size, 2);
  const kept = split.find(cluster => cluster.clusterId === '1kyz06w');
  assert.ok([kept, ...kept.relatedArticles].some(row => row.link === gas[0].link));
  assert.ok(split.every(cluster => ![cluster, ...cluster.relatedArticles].some(row => row.link === gas[0].link) ||
    ![cluster, ...cluster.relatedArticles].some(row => row.link === fraud[0].link)));
  const membership = clusters => clusters.map(cluster => [cluster.clusterId, [cluster.link, ...cluster.relatedArticles.map(row => row.link)].sort()]).sort();
  assert.deepEqual(membership(await publish(split)), membership(split));
});

test('stored coverage with a missing vector or a coherent multi-source story remains intact', async () => {
  const { gas, fraud, roundup } = hanoiCoverage();
  const incomplete = [...gas, ...fraud, { ...roundup, _vec: undefined }];
  const coherent = [1, 2, 3, 4, 5].map(makeArticle);
  for (const articles of [incomplete, coherent]) {
    const result = await runIncrementalHnswClustering(articles, [storedCluster('same', articles)]);
    assert.deepEqual(coverageSizes(result.autoMergedClusters), [5]);
    assert.equal(result.autoMergedClusters[0].clusterId, 'same');
  }
});

test('publication also repairs retained coverage older than the active HNSW window', () => {
  const { gas, fraud, roundup } = hanoiCoverage(0.92, new Date(Date.now() - 4 * 86400_000).toISOString());
  const articles = [...gas, ...fraud, roundup];
  const vectors = new Map(articles.map(article => [article.link, article._vec]));
  const [head, ...others] = articles.map(({ _vec, ...article }) => article);
  const stored = storedCluster('1kyz06w', [head, ...others]);
  stored.verification = { method: 'deterministic_resolver' };
  const { clusters } = buildPublicationClusterSnapshot({
    candidates: [], autoMergedClusters: [], reviewedClusters: [], reviewGroups: [],
    existingClusters: [stored], storyIdRetentionClusters: [stored], vectorOf: article => vectors.get(article.link)
  });
  assert.equal(clusters.length, 2);
  assert.deepEqual(clusters.flatMap(cluster => [cluster, ...cluster.relatedArticles]).map(article => article.link).sort(),
    articles.map(article => article.link).sort());
  assert.ok(clusters.find(cluster => cluster.clusterId === '1kyz06w').relatedArticles.every(article => !fraud.some(f => f.link === article.link)));
});
