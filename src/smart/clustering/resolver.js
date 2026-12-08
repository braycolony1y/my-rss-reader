// Deterministic resolver for ambiguous cluster pairs (replaces the old LLM verification chain).
//
// The HNSW stage leaves "review" groups: article sets whose cosine similarity sits in the review
// band but below auto-merge. Every group already arrives split into deterministic components
// (group.deferredComponents, the established or auto-merged clusters). The resolver decides, per
// pair of components, whether to merge them. It merges ONLY on strong shared evidence and
// otherwise keeps them separate (the same safe fallback the pipeline always had):
//
//   gate    same language, both timestamps known and within `maxHours`, no hard event conflict,
//           cosine >= review threshold + `cosineMargin` (a vector must exist; no vector, no merge)
//   points  shared named entities (0-2), shared number or money amount (1-2: money and percent
//           count double), shared place (1), publication within `closeHours` (1)
//   merge   points >= `minPoints`, at least one entity point, and at least one number or place point
//
// Merges are agglomerative (strongest link first). Two multi-article groups
// need independent witnesses on both sides. Size, conflicts and structural
// validation can also veto a merge.
import { getArticleId, createGroupId } from '../articles/identity.js';
import { detectArticleLanguage } from '../articles/language.js';
import { SMART_NEWS_CLUSTER_CONFIG, HOUR_MS } from '../config.js';
import { parsePublishedTimestamp } from '../dates/publication-time.js';
import { detectEventConflicts } from './event-evidence.js';
import { validatePartitionSteps } from './partition-validation.js';
import { deferredReviewPartitions } from './review-groups.js';
import { extractEvidence, BROAD_PLACES } from './resolver-evidence.js';
import { classifyE5Match, cosineSimilarity, MatchDecision } from './similarity.js';
import { runSynchronously, runYielding } from '../../utils/yield-budget.js';

export const RESOLVER_CONFIG = Object.freeze({
  cosineMargin: 0.02,
  maxHours: 36,
  closeHours: 6,
  minPoints: 4,
  maxClusterArticles: 30,
  sampleArticles: 4
});

const evidenceCache = new WeakMap();
const evidenceOf = article => {
  let evidence = evidenceCache.get(article);
  if (!evidence) { evidence = extractEvidence(article); evidenceCache.set(article, evidence); }
  return evidence;
};
const intersection = (left, right) => [...left].filter(value => right.has(value));

function countEntities(a, b) {
  const phrases = intersection(a.phrases, b.phrases);
  const acronyms = intersection(a.acronyms, b.acronyms);
  const inSharedRun = new Set(phrases.flatMap(phrase => [...a.runs.get(phrase), ...b.runs.get(phrase)].flatMap(run => run.split(' '))));
  const singles = intersection(a.tokens, b.tokens).filter(token => !inSharedRun.has(token));
  if (!phrases.length && !acronyms.length) return singles.length >= 2 ? 1 : 0;
  if (singles.length || acronyms.length >= 2 || (phrases.length && acronyms.length)) return 2;
  const distinctRuns = (article, first, second) =>
    [...article.runs.get(first)].every(run => !article.runs.get(second).has(run));
  if (phrases.some((first, i) => phrases.slice(i + 1).some(second =>
    distinctRuns(a, first, second) && distinctRuns(b, first, second)))) return 2;
  return 1;
}

/**
 * Evidence points for one pair of articles. Pure and synchronous; the vectors are injected.
 * @returns {{ merge:boolean, reason:string, points:number, cosine:number, entityPoints:number,
 *             numberPoints:number, placePoints:number, timePoints:number }}
 */
export function scorePair(left, right, { vectorOf = article => article._vec, config = RESOLVER_CONFIG } = {}) {
  const reject = (reason, extra = {}) => ({ merge: false, reason, points: 0, cosine: 0, entityPoints: 0, numberPoints: 0, placePoints: 0, timePoints: 0, ...extra });
  const languageLeft = left.language || detectArticleLanguage(left);
  const languageRight = right.language || detectArticleLanguage(right);
  if (languageLeft !== 'unknown' && languageRight !== 'unknown' && languageLeft !== languageRight) return reject('cross_language');

  const leftAt = parsePublishedTimestamp(left.pubDate), rightAt = parsePublishedTimestamp(right.pubDate);
  if (!Number.isFinite(leftAt) || !Number.isFinite(rightAt)) return reject('unknown_time');
  const hours = Math.abs(leftAt - rightAt) / HOUR_MS;
  if (hours > config.maxHours) return reject('too_far_apart_in_time');
  if (detectEventConflicts(left, right).hasHardConflict) return reject('event_conflict');

  const vectorLeft = vectorOf(left), vectorRight = vectorOf(right);
  if (!vectorLeft || !vectorRight) return reject('no_vector');
  const cosine = cosineSimilarity(vectorLeft, vectorRight);
  if (cosine < SMART_NEWS_CLUSTER_CONFIG.thresholds.sameLanguage.review + config.cosineMargin) return reject('below_review_band', { cosine });

  const a = evidenceOf(left), b = evidenceOf(right);
  const entityPoints = countEntities(a, b);

  const sharedNumbers = intersection(new Set(a.numbers.keys()), new Set(b.numbers.keys()));
  const numberPoints = sharedNumbers.length ? (sharedNumbers.some(key => a.numbers.get(key) !== 'plain') ? 2 : 1) : 0;
  const placePoints = intersection(a.places, b.places).some(place => !BROAD_PLACES.has(place)) ? 1 : 0;
  const timePoints = hours <= config.closeHours ? 1 : 0;

  const points = entityPoints + numberPoints + placePoints + timePoints;
  const merge = points >= config.minPoints && entityPoints >= 1 && numberPoints + placePoints >= 1;
  return { merge, reason: merge ? 'strong_shared_evidence' : 'insufficient_evidence', points, cosine, entityPoints, numberPoints, placePoints, timePoints };
}

// The normal E5 review band can corroborate a link but still needs a strict
// resolver or auto-merge pair to anchor a new union.
export function coverageSupport(left, right, { vectorOf = article => article._vec, config = RESOLVER_CONFIG, tolerant = false } = {}) {
  const cosine = cosineSimilarity(vectorOf(left), vectorOf(right));
  const { review, autoMerge } = SMART_NEWS_CLUSTER_CONFIG.thresholds.sameLanguage;
  if (cosine < review) return 0;
  const match = classifyE5Match(left, right, cosine);
  if (match.decision !== MatchDecision.REJECT) return cosine;
  // A very close paraphrase can lack headline overlap. Preserve existing
  // coverage on that basis, or on concrete evidence at the review boundary.
  if (tolerant && match.evidence && !match.evidence.reason &&
      (cosine >= autoMerge - 0.01 || match.evidence.score >= 2)) return cosine;
  return scorePair(left, right, { vectorOf, config }).merge ? cosine : 0;
}

// When both components have other articles, the supporting pairs must
// include at least two different articles on each side.
export function* independentSupportSteps(left, right, anchorLeft, anchorRight, supports) {
  if (left.length < 2 || right.length < 2) return true;
  let replacesLeft = false, replacesRight = false;
  for (const a of left) {
    for (const b of right) {
      if (a === anchorLeft && b === anchorRight) continue;
      yield 'checkIndependentCoverage';
      if (!supports(a, b)) continue;
      if (a !== anchorLeft && b !== anchorRight) return true;
      if (a !== anchorLeft) replacesLeft = true;
      if (b !== anchorRight) replacesRight = true;
      if (replacesLeft && replacesRight) return true;
    }
  }
  return false;
}

function sampleOf(articles, size) {
  return [...articles]
    .sort((x, y) => (parsePublishedTimestamp(y.pubDate) || 0) - (parsePublishedTimestamp(x.pubDate) || 0) || getArticleId(x).localeCompare(getArticleId(y)))
    .slice(0, size);
}

/**
 * Partition one review group. Components that share strong evidence are merged.
 * @returns {{ partitions:object[], merges:object[], componentCount:number }}
 *   partitions: resolved groups in the same shape the publication step has always consumed.
 */
function* resolveReviewGroupSteps(group, { vectorOf, config = RESOLVER_CONFIG } = {}) {
  const components = deferredReviewPartitions(group, 'resolver').map(partition => partition.articles);
  yield 'partitionReviewComponents';
  const samples = [];
  for (const articles of components) {
    samples.push(sampleOf(articles, config.sampleArticles));
    yield 'sampleReviewComponents';
  }

  const links = [];
  for (let i = 0; i < components.length; i++) {
    for (let j = i + 1; j < components.length; j++) {
      let best = null;
      for (const left of samples[i]) {
        for (const right of samples[j]) {
          const score = scorePair(left, right, { vectorOf, config });
          if (score.merge && (!best || score.points > best.points || (score.points === best.points && score.cosine > best.cosine))) best = { ...score, left, right };
          yield 'scoreReviewPairs';
        }
      }
      if (best) links.push({ i, j, ...best });
    }
  }
  const linkKey = link => [getArticleId(link.left), getArticleId(link.right)].sort().join('|');
  links.sort((x, y) => y.points - x.points || y.cosine - x.cosine || linkKey(x).localeCompare(linkKey(y)));
  yield 'sortReviewLinks';

  const owner = components.map((_, index) => index);       // component -> cluster id
  const members = new Map(components.map((_, index) => [index, [index]]));
  const merges = [];
  for (const link of links) {
    yield 'mergeReviewLinks';
    const ci = owner[link.i], cj = owner[link.j];
    if (ci === cj) continue;
    const left = members.get(ci), right = members.get(cj);
    const articles = [...left, ...right].flatMap(index => components[index]);
    if (articles.length > config.maxClusterArticles) continue;
    if (!(yield* independentSupportSteps(
      left.flatMap(index => components[index]), right.flatMap(index => components[index]),
      link.left, link.right, (a, b) => coverageSupport(a, b, { vectorOf, config })
    ))) continue;
    // Every sampled cross pair must be free of hard conflicts, not just the linking pair.
    let conflicted = false;
    conflictCheck:
    for (const x of left) {
      for (const y of right) {
        for (const a of samples[x]) {
          for (const b of samples[y]) {
            yield 'checkMergeConflicts';
            if (detectEventConflicts(a, b).hasHardConflict) {
              conflicted = true;
              break conflictCheck;
            }
          }
        }
      }
    }
    if (conflicted) continue;
    if (!(yield* validatePartitionSteps({ clusters: [{ articleIds: articles.map(getArticleId) }] }, articles))) continue;
    for (const index of right) owner[index] = ci;
    members.set(ci, [...left, ...right]);
    members.delete(cj);
    merges.push({ componentIds: [link.i, link.j], points: link.points, cosine: Number(link.cosine.toFixed(4)), reason: link.reason,
      entityPoints: link.entityPoints, numberPoints: link.numberPoints, placePoints: link.placePoints, timePoints: link.timePoints });
  }

  const partitions = [];
  for (const indexes of members.values()) {
    yield 'buildReviewPartitions';
    const articles = indexes.flatMap(index => components[index]);
    const merged = indexes.length > 1;
    // A group that is not a full repartition only needs its changes: untouched components stay as published.
    if (!merged && !group.fullRepartition) continue;
    partitions.push({
      reviewRequestId: group.id,
      id: createGroupId(articles),
      articles,
      verified: merged,
      verification: merged
        ? { method: 'deterministic_resolver', reason: 'strong_shared_evidence' }
        : { method: articles.length > 1 ? 'deterministic_components' : 'kept_separate', reason: 'insufficient_evidence' }
    });
  }
  return { partitions, merges, componentCount: components.length };
}

export const resolveReviewGroup = (group, options) =>
  runSynchronously(resolveReviewGroupSteps(group, options));

function* resolveGroupBatches(groups, options) {
  const statistics = {
    ambiguousGroupsTotal: groups.length,
    ambiguousGroupsMerged: 0,
    ambiguousGroupsKeptSeparate: 0,
    mergedComponentPairs: 0,
    reviewedArticleCount: 0,
    storyRelationships: [],
    groupResults: []
  };
  const clusters = [];
  for (const group of groups) {
    if (!group?.articles?.length) continue;
    const { partitions, merges, componentCount } = yield* resolveReviewGroupSteps(group, options);
    for (const partition of partitions) {
      clusters.push(partition);
      yield 'collectReviewPartitions';
    }
    statistics.reviewedArticleCount += group.articles.length;
    statistics.mergedComponentPairs += merges.length;
    if (merges.length) statistics.ambiguousGroupsMerged++; else statistics.ambiguousGroupsKeptSeparate++;
    statistics.groupResults.push({ groupId: group.id, articleCount: group.articles.length, componentCount, merges });
  }
  return { clusters, ...statistics };
}

/** Resolve every review group. Same result shape the publication stage reads. */
export function resolveAmbiguousGroups(groups, options = {}) {
  return runSynchronously(resolveGroupBatches(groups, options));
}

export function resolveAmbiguousGroupsAsync(groups, options = {}, yielder) {
  return runYielding(resolveGroupBatches(groups, options), yielder);
}
