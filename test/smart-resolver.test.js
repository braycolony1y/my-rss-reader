import test from 'node:test';
import assert from 'node:assert/strict';
import { getArticleId } from '../src/smart/articles/identity.js';
import { extractEvidence, extractNumbers } from '../src/smart/clustering/resolver-evidence.js';
import { scorePair, resolveReviewGroup, resolveAmbiguousGroups, resolveAmbiguousGroupsAsync, RESOLVER_CONFIG } from '../src/smart/clustering/resolver.js';
import { integrateIncrementalReviews, prepareIncrementalReviewGroups, prepareIncrementalReviewGroupsAsync, deferredReviewPartitions } from '../src/smart/clustering/review-groups.js';
import { buildPublicationClusterSnapshot, buildPublicationClusterSnapshotAsync } from '../src/smart/clustering/publication-snapshot.js';
import { canReuseSmartSnapshot } from '../src/smart/refresh/reuse-policy.js';
import { createYielder } from '../src/utils/yield-budget.js';
import { hanoiCoverage } from './helpers/smart-bridge-fixture.js';

const T0 = Date.parse('2026-11-20T08:00:00.000Z');
const at = hours => new Date(T0 + hours * 3600_000).toISOString();
const article = (name, title, { hours = 0, description = '', language = 'en', extra = {} } = {}) => ({
  link: `https://${name}.test/story`, articleKey: `https://${name}.test/story`, title, description, language,
  pubDate: at(hours), smartCategory: 'news_global', feedTitle: name, ...extra
});

// Vectors with a chosen cosine to the reference direction (1, 0).
const unitAt = cosine => [cosine, Math.sqrt(1 - cosine * cosine)];
const vectors = (map) => article => map.get(article.link) || null;
const pairVectors = (a, b, cosine) => vectors(new Map([[a.link, [1, 0]], [b.link, unitAt(cosine)]]));

const boeingA = article('wire-a', 'Boeing agrees to $4.3 billion settlement with Justice Department in Seattle', { hours: 0 });
const boeingB = article('wire-b', 'Justice Department reaches $4.3 billion settlement with Boeing', { hours: 2 });

test('evidence extraction finds entities, money, percent and places and folds diacritics', () => {
  const evidence = extractEvidence(article('x', 'Thủ tướng Phạm Minh Chính thăm Hà Nội, cam kết 25 tỷ USD', { language: 'vi' }));
  assert.ok(evidence.places.has('ha noi'));
  assert.ok(evidence.phrases.has('minh chinh'));
  assert.ok(!evidence.phrases.has('pham minh'));
  assert.equal(extractNumbers('25 tỷ USD').has('money:25000000000'), true);
  assert.equal(extractNumbers('$25 billion').has('money:25000000000'), true);
  assert.equal(extractNumbers('Giá tăng 3,5%').has('percent:3.5'), true);
  assert.equal(extractNumbers('năm 2026 và 12 người').size, 0);
  assert.equal(extractNumbers('1.250.000 đồng').has('money:1250000'), true);
});

test('Vietnamese institutional abbreviations and common name prefixes give no entity point', () => {
  const a = article('x', 'TP HCM, UBND, HĐND, CSĐT, CQĐT, CSGT, BCA, QL, KCN, TTXVN, PCCC, THPT, THCS, ĐH, GS, TS, PGS, BS: Nguyễn Văn Nam', { language: 'vi' });
  const b = article('y', 'TP.HCM, UBND, HDND, CSDT, CQDT, CSGT, BCA, QL, KCN, TTXVN, PCCC, THPT, THCS, DH, GS, TS, PGS, BS: Nguyễn Văn Sơn', { language: 'vi' });
  assert.equal(extractEvidence(a).acronyms.size, 0);
  const score = scorePair(a, b, { vectorOf: pairVectors(a, b, 0.92) });
  assert.equal(score.entityPoints, 0);
  assert.equal(score.placePoints, 1);
  assert.equal(score.merge, false);
});

test('overlapping names and their repeated mentions count once, independent entities count twice', () => {
  const a = article('x', 'Vụ nổ phố Nguyễn Văn Tuyết tại Hà Nội', { language: 'vi', description: 'Phố Nguyễn Văn Tuyết tại Hà Nội.' });
  const b = article('y', 'Điều tra vụ nổ phố Nguyễn Văn Tuyết', { language: 'vi', description: 'Phố Nguyễn Văn Tuyết tại Hà Nội.' });
  const points = (a, b) => scorePair(a, b, { vectorOf: pairVectors(a, b, 0.92) }).entityPoints;
  assert.equal(points(a, b), 1);
  a.description += ' Phạm Minh Chính phát biểu.';
  b.description += ' Phạm Minh Chính chủ trì cuộc họp.';
  assert.equal(points({ ...a }, { ...b }), 2);
  const c = article('z', 'Tin mới về New York Stock Exchange', { description: 'New York Stock Exchange giao dịch sáng nay.' });
  assert.equal(points(c, { ...c, link: 'https://another.test/story' }), 1);
});

test('roundup review can attach to either story but cannot bridge the two across refreshes', () => {
  const { gas, fraud, roundup } = hanoiCoverage();
  for (const first of [gas, fraud]) {
    const other = first === gas ? fraud : gas;
    const stored = { articles: first, established: true };
    const pending = [{ articles: [first[0], roundup] }];
    const automatic = [stored, { articles: [roundup] }];
    const requests = prepareIncrementalReviewGroups(pending, automatic);
    const { clusters } = resolveAmbiguousGroups(requests);
    assert.equal(scorePair(first[0], roundup).merge, true);
    assert.equal(scorePair(other[0], roundup).merge, true);
    assert.equal(scorePair(first[0], other[0]).merge, false);
    const joined = integrateIncrementalReviews(automatic, clusters, requests);
    assert.deepEqual(joined.map(group => group.articles.length), [3]);
    const next = [...joined, { articles: other, established: true }];
    const laterRequests = prepareIncrementalReviewGroups([{ articles: [roundup, other[0]] }], next);
    const later = resolveAmbiguousGroups(laterRequests);
    assert.equal(later.mergedComponentPairs, 0);
    assert.deepEqual(integrateIncrementalReviews(next, later.clusters, laterRequests).map(group => group.articles.length), [3, 2]);
  }

  const automatic = [{ articles: gas }, { articles: [roundup] }, { articles: fraud }];
  const requests = prepareIncrementalReviewGroups([{ articles: [gas[0], roundup] }, { articles: [fraud[0], roundup] }], automatic);
  assert.equal(requests.length, 1);
  const resolved = resolveAmbiguousGroups(requests);
  assert.equal(resolved.mergedComponentPairs, 1);
  assert.deepEqual(integrateIncrementalReviews(automatic, resolved.clusters, requests).map(group => group.articles.length).sort(), [2, 3]);
});

test('strong shared evidence merges: shared entity plus money amount plus close timestamps', () => {
  const score = scorePair(boeingA, boeingB, { vectorOf: pairVectors(boeingA, boeingB, 0.92) });
  assert.equal(score.merge, true);
  assert.ok(score.points >= RESOLVER_CONFIG.minPoints);
  assert.ok(score.entityPoints >= 1 && score.numberPoints === 2 && score.timePoints === 1);
});

test('a high cosine alone never merges: no shared entities or numbers', () => {
  const a = article('a', 'Apple unveils a new phone with a faster chip');
  const b = article('b', 'Apple shares slide after a weak quarterly outlook', { hours: 1 });
  const score = scorePair(a, b, { vectorOf: pairVectors(a, b, 0.93) });
  assert.equal(score.merge, false);
  assert.equal(score.reason, 'insufficient_evidence');
});

test('gates: cosine below the review band, missing vector, distance in time, other language, hard conflict', () => {
  const low = scorePair(boeingA, boeingB, { vectorOf: pairVectors(boeingA, boeingB, 0.89) });
  assert.equal(low.merge, false); assert.equal(low.reason, 'below_review_band');
  assert.equal(scorePair(boeingA, boeingB, { vectorOf: () => null }).reason, 'no_vector');
  const late = { ...boeingB, pubDate: at(60) };
  assert.equal(scorePair(boeingA, late, { vectorOf: pairVectors(boeingA, late, 0.95) }).reason, 'too_far_apart_in_time');
  const vietnamese = { ...boeingB, language: 'vi' };
  assert.equal(scorePair(boeingA, vietnamese, { vectorOf: pairVectors(boeingA, vietnamese, 0.95) }).reason, 'cross_language');
  const conflicted = { ...boeingA, eventDate: '2026-11-01' }, other = { ...boeingB, eventDate: '2026-11-19' };
  assert.equal(scorePair(conflicted, other, { vectorOf: pairVectors(conflicted, other, 0.95) }).reason, 'event_conflict');
  const undated = { ...boeingB, pubDate: '' };
  assert.equal(scorePair(boeingA, undated, { vectorOf: pairVectors(boeingA, undated, 0.95) }).reason, 'unknown_time');
});

test('a place alone is not enough without an entity point', () => {
  const a = article('a', 'Storm hits Hanoi overnight', { description: 'Heavy rain flooded streets across Hanoi, Vietnam.' });
  const b = article('b', 'Heavy rain floods streets in Hanoi, Vietnam', { hours: 1 });
  const score = scorePair(a, b, { vectorOf: pairVectors(a, b, 0.93) });
  assert.equal(score.merge, false);
});

test('a country-level place is not the place point, a city or province still is', () => {
  const mk = place => [
    article('a', `Samsung Electronics and Galaxy Fold sales surge in ${place}`),
    article('b', `Samsung Electronics hires staff and Galaxy Fold supply grows in ${place}`, { hours: 1 })
  ];
  const [ca, cb] = mk('China');
  const country = scorePair(ca, cb, { vectorOf: pairVectors(ca, cb, 0.93) });
  assert.equal(country.placePoints, 0);
  assert.equal(country.merge, false, 'a shared country must not produce a false merge');
  const [va, vb] = mk('Vietnam');
  assert.equal(scorePair(va, vb, { vectorOf: pairVectors(va, vb, 0.93) }).placePoints, 0);
  const [ha, hb] = mk('Da Nang');
  const city = scorePair(ha, hb, { vectorOf: pairVectors(ha, hb, 0.93) });
  assert.equal(city.placePoints, 1);
  assert.equal(city.merge, true);
});

test('resolveReviewGroup merges components on strong evidence and keeps the rest separate', () => {
  const unrelated = article('other', 'Local council approves new bus lanes downtown', { hours: 1 });
  const group = { id: 'g1', fullRepartition: false, articles: [boeingA, boeingB, unrelated],
    deferredComponents: [[boeingA], [boeingB], [unrelated]], reviewUniverse: [boeingA, boeingB, unrelated] };
  const map = new Map([[boeingA.link, [1, 0]], [boeingB.link, unitAt(0.92)], [unrelated.link, unitAt(0.5)]]);
  const { partitions, merges } = resolveReviewGroup(group, { vectorOf: vectors(map) });
  assert.equal(merges.length, 1);
  assert.equal(partitions.length, 1, 'only the merge is emitted for a non-repartition group');
  assert.deepEqual(partitions[0].articles.map(getArticleId).sort(), [boeingA, boeingB].map(getArticleId).sort());
  assert.equal(partitions[0].verification.method, 'deterministic_resolver');
  assert.equal(partitions[0].verified, true);
});

test('a full repartition emits every component so nothing is lost; unmerged ones stay separate', () => {
  const unrelated = article('other', 'Local council approves new bus lanes downtown', { hours: 1 });
  const group = { id: 'g2', fullRepartition: true, articles: [boeingA, unrelated], deferredComponents: [[boeingA], [unrelated]], reviewUniverse: [boeingA, unrelated] };
  const { partitions, merges } = resolveReviewGroup(group, { vectorOf: vectors(new Map([[boeingA.link, [1, 0]], [unrelated.link, unitAt(0.91)]])) });
  assert.equal(merges.length, 0);
  assert.equal(partitions.length, 2);
  assert.ok(partitions.every(partition => partition.verification.method === 'kept_separate'));
});

test('no vectors at all means everything stays separate (conservative)', () => {
  const group = { id: 'g3', fullRepartition: false, articles: [boeingA, boeingB], deferredComponents: [[boeingA], [boeingB]], reviewUniverse: [boeingA, boeingB] };
  const result = resolveAmbiguousGroups([group], { vectorOf: () => null });
  assert.equal(result.clusters.length, 0);
  assert.equal(result.ambiguousGroupsKeptSeparate, 1);
  assert.equal(result.mergedComponentPairs, 0);
});

test('resolver output integrates into the established clusters', () => {
  const group = { id: 'g4', fullRepartition: false, articles: [boeingA, boeingB], deferredComponents: [[boeingA], [boeingB]], reviewUniverse: [boeingA, boeingB] };
  const { clusters } = resolveAmbiguousGroups([group], { vectorOf: pairVectors(boeingA, boeingB, 0.92) });
  const automatic = [{ id: 'c1', articles: [boeingA], verification: { method: 'kept_separate' } }, { id: 'c2', articles: [boeingB], verification: { method: 'kept_separate' } }];
  const groups = integrateIncrementalReviews(automatic, clusters, [group]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].articles.length, 2);
  assert.equal(groups[0].verification.method, 'deterministic_resolver');
});

test('two established groups still merge when different articles corroborate the event', () => {
  const left = [boeingA, { ...boeingA, link: 'https://wire-third.test/story' }];
  const right = [boeingB, { ...boeingB, link: 'https://wire-fourth.test/story' }];
  const vectorOf = row => left.includes(row) ? [1, 0] : unitAt(0.92);
  const group = { id: 'confirmed', articles: [...left, ...right], fullRepartition: true, deferredComponents: [left, right] };
  const { partitions, merges } = resolveReviewGroup(group, { vectorOf });
  assert.equal(merges.length, 1);
  assert.deepEqual(partitions.map(partition => partition.articles.length), [4]);
});

test('a merge that fails structural validation is skipped instead of failing the refresh', () => {
  // Titles share nothing, so the token-based connectivity check in the publication step rejects the pair.
  const a = article('a', 'Boeing agrees to $4.3 billion settlement', { hours: 0 });
  const b = { ...boeingB, title: 'Justice Department $4.3 billion' };
  const forced = [{ reviewRequestId: 'g5', id: 'p', articles: [a, b], verified: true, verification: { method: 'deterministic_resolver' } }];
  const automatic = [{ id: 'c1', articles: [a] }, { id: 'c2', articles: [b] }];
  const groups = integrateIncrementalReviews(automatic, forced, [{ id: 'g5', articles: [a, b], deferredComponents: [[a], [b]] }]);
  assert.equal(groups.length, 2);
  assert.ok(groups.every(group => group.articles.length === 1));
});

test('resolution is deterministic regardless of input order', () => {
  const unrelated = article('other', 'Local council approves new bus lanes downtown', { hours: 1 });
  const base = { id: 'g6', fullRepartition: true };
  const map = new Map([[boeingA.link, [1, 0]], [boeingB.link, unitAt(0.92)], [unrelated.link, unitAt(0.5)]]);
  const one = resolveReviewGroup({ ...base, articles: [boeingA, boeingB, unrelated], deferredComponents: [[boeingA], [boeingB], [unrelated]] }, { vectorOf: vectors(map) });
  const two = resolveReviewGroup({ ...base, articles: [unrelated, boeingB, boeingA], deferredComponents: [[unrelated], [boeingB], [boeingA]] }, { vectorOf: vectors(map) });
  const key = result => result.partitions.map(partition => partition.articles.map(getArticleId).sort().join('+')).sort().join('|');
  assert.equal(key(one), key(two));
});

const snapshotOf = (articles, automatic, reviewed, reviewGroups) => buildPublicationClusterSnapshot({
  candidates: articles, autoMergedClusters: automatic, reviewedClusters: reviewed, reviewGroups,
  clusterVersionChanged: false, existingClusters: [], isTargeted: false, storyIdRetentionClusters: [], storyRelationships: []
});
const publishedIds = snapshot => snapshot.clusters.flatMap(cluster => [cluster, ...(cluster.relatedArticles || [])].map(getArticleId));

test('a full repartition resolved with no evidence still publishes every article exactly once', () => {
  const nasa = n => article(`nasa${n}`, `NASA launches Artemis rocket number ${n}`, { hours: n, description: `NASA launched the Artemis rocket ${n} from Kennedy Space Center on Monday.` });
  const articles = [1, 2, 3, 4].map(nasa);
  const automatic = [{ articles: [articles[0], articles[1]], established: true }, { articles: [articles[2], articles[3]], established: true }];
  const reviewGroups = prepareIncrementalReviewGroups([{ id: 'x', articles: [articles[0], articles[2]] }, { id: 'y', articles: [articles[1], articles[3]] }], automatic);
  assert.ok(reviewGroups[0].fullRepartition);
  const { clusters } = resolveAmbiguousGroups(reviewGroups, { vectorOf: () => null });
  const ids = publishedIds(snapshotOf(articles, automatic, clusters, reviewGroups));
  assert.equal(ids.length, 4);
  assert.equal(new Set(ids).size, 4);
});

test('a non-repartition group resolved with no evidence leaves the automatic clusters untouched', () => {
  const nasa = n => article(`nasa${n}`, `NASA launches Artemis rocket number ${n}`, { hours: n });
  const articles = [1, 2, 3, 4, 5, 6].map(nasa);
  const automatic = articles.map(a => ({ articles: [a], established: false }));
  const requests = [[0, 1], [2, 3], [4, 5]].map(([i, j], n) => ({ id: `g${n}`, articles: [articles[i], articles[j]], fullRepartition: false }));
  const reviewGroups = prepareIncrementalReviewGroups(requests, automatic);
  const { clusters, ambiguousGroupsKeptSeparate } = resolveAmbiguousGroups(reviewGroups, { vectorOf: () => null });
  assert.equal(ambiguousGroupsKeptSeparate, 3);
  assert.equal(snapshotOf(articles, automatic, clusters, reviewGroups).clusters.length, 6);
});

test('deferred partitions stay disjoint when stored and current components overlap', () => {
  const [a, b, c] = ['a', 'b', 'c'].map(name => article(name, `Story ${name}`));
  const partitions = deferredReviewPartitions({ id: 'g', articles: [a, b, c], deferredComponents: [[a, b], [a], [c]] }, 'resolver');
  const ids = partitions.flatMap(partition => partition.articles.map(getArticleId));
  assert.equal(ids.length, 3);
  assert.equal(new Set(ids).size, 3);
});

test('a snapshot with a recorded deferral is not reused', async () => {
  const db = { get: async key => key === 'smartDeferredReviewGroups' ? { groups: [{ reason: 'time_budget' }] } : key === 'smartClusteringAlgorithmVersion' ? 'x' : null };
  assert.equal(await canReuseSmartSnapshot({ forceRebuild: false, currentSignature: 's', previousSignature: 's', previousAiConfiguration: 'c', aiConfiguration: 'c', db }), false);
});

test('budgeted review and publication preserve membership, order and snapshot metadata', async t => {
  t.mock.method(Date, 'now', () => T0 + 6 * 3600_000);
  const yielder = createYielder({ budgetMs: 0 });
  const nasa = article('nasa', 'NASA approves Kennedy Space Center launch', { hours: 1 });
  const stored = article('old', 'Previous industry report', { hours: -12, extra: { clusterId: 'old-id', relatedArticles: [] } });
  const candidates = [boeingA, boeingB, nasa];
  const automatic = candidates.map(a => ({ articles: [a] }));
  const requests = [{ articles: [boeingA, boeingB] }];
  const reviewGroups = prepareIncrementalReviewGroups(requests, automatic);
  assert.deepEqual(await prepareIncrementalReviewGroupsAsync(requests, automatic, yielder), reviewGroups);
  const options = { vectorOf: pairVectors(boeingA, boeingB, 0.92) };
  const resolved = resolveAmbiguousGroups(reviewGroups, options);
  assert.equal(resolved.mergedComponentPairs, 1);
  let otherImmediateRan = false;
  setImmediate(() => { otherImmediateRan = true; });
  const asyncResult = await resolveAmbiguousGroupsAsync(reviewGroups, options, yielder);
  assert.ok(otherImmediateRan);
  assert.deepEqual(asyncResult, resolved);
  const fixture = {
    candidates, autoMergedClusters: automatic, reviewedClusters: resolved.clusters, reviewGroups,
    existingClusters: [stored], storyIdRetentionClusters: [{ ...boeingA, clusterId: 'retained-id' }],
    storyRelationships: [{ type: 'related_development', leftArticleIds: [getArticleId(boeingA)], rightArticleIds: [getArticleId(nasa)] }]
  };
  const expected = buildPublicationClusterSnapshot(structuredClone(fixture));
  const actual = await buildPublicationClusterSnapshotAsync(structuredClone(fixture), yielder);
  assert.deepEqual(actual, expected);
  assert.equal(JSON.stringify(actual.clusters), JSON.stringify(expected.clusters));
  assert.equal(actual.clusters.find(cluster => cluster.clusterId === 'retained-id').broaderStory.events.length, 2);
  assert.ok(actual.clusters.some(cluster => cluster.clusterId === 'old-id'));
});

test('overlapping review requests still reject a merge that would undo a separation', async () => {
  const candidates = [boeingA, boeingB];
  const automatic = candidates.map(a => ({ articles: [a] }));
  const reviewGroups = [{ id: 'separate' }, { id: 'merge' }];
  const reviewedClusters = [
    { reviewRequestId: 'separate', articles: [boeingA] },
    { reviewRequestId: 'separate', articles: [boeingB] },
    { reviewRequestId: 'merge', articles: candidates, verification: { method: 'deterministic_resolver' } }
  ];
  const fixture = { candidates, autoMergedClusters: automatic, reviewedClusters, reviewGroups, existingClusters: [], storyIdRetentionClusters: [] };
  const error = { code: 'CLUSTER_VERIFICATION_UNRESOLVED' };
  assert.throws(() => buildPublicationClusterSnapshot(fixture), error);
  await assert.rejects(buildPublicationClusterSnapshotAsync(fixture), error);
});
