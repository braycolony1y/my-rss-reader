import { survivingArticleSteps, survivingClusterSteps } from '../prefilter/boundaries.js';
import { capturePrefilterDecisions } from '../prefilter/state.js';
import { retainStoryIdSteps } from '../../articles/story-ranking.js';
import { getArticleId, stableId } from '../articles/identity.js';
import { detectArticleLanguage } from '../articles/language.js';
import { DAY_MS, HOUR_MS } from '../config.js';
import { parsePublishedTimestamp } from '../dates/publication-time.js';
import { hostFromUrl } from '../sources/identity.js';
import { buildCluster, cleanStoredCluster } from './cluster.js';
import { attachBroaderStorySteps } from './relationships.js';
import { integrateReviewSteps } from './review-groups.js';
import { getSmartDestinationPartition } from './similarity.js';
import { eligibleCoverageSize, splitCoverageBridgeSteps } from './bridge-repair.js';
import { runSynchronously, runYielding } from '../../utils/yield-budget.js';

function* assertCandidateMembership(candidates, rawGroups) {
  const expectedIds = new Set();
  const seenIds = new Set();
  for (const article of candidates) {
    expectedIds.add(getArticleId(article));
    yield 'indexCandidates';
  }
  for (const group of rawGroups) {
    if (!group || !Array.isArray(group.articles) || !group.articles.length) {
      throw new Error('Invariant failed: empty raw group');
    }
    for (const article of group.articles) {
      const id = getArticleId(article);
      if (!expectedIds.has(id)) throw new Error(`Invariant failed: unexpected article ${id}`);
      if (seenIds.has(id)) throw new Error(`Invariant failed: duplicate article ${id}`);
      seenIds.add(id);
      yield 'validateRawGroups';
    }
  }

  let missing = 0;
  const examples = [];
  for (const id of expectedIds) {
    if (!seenIds.has(id)) {
      missing++;
      if (examples.length < 5) examples.push(id);
    }
    yield 'checkMissingCandidates';
  }
  if (missing) throw new Error(`Invariant failed: missing ${missing} article(s): ${examples.join(', ')}`);
}

function getClusterArticleLinks(cluster) {
  return new Set([cluster?.link, ...(Array.isArray(cluster?.relatedArticles)
    ? cluster.relatedArticles.map(article => article.link)
    : [])].filter(Boolean));
}

function getLatestClusterCoverageTime(cluster) {
  let latest = parsePublishedTimestamp(cluster?.pubDate);
  if (Array.isArray(cluster?.relatedArticles)) {
    for (const article of cluster.relatedArticles) {
      const timestamp = parsePublishedTimestamp(article.pubDate);
      if (Number.isFinite(timestamp)) latest = Number.isFinite(latest) ? Math.max(latest, timestamp) : timestamp;
    }
  }
  return Number.isFinite(latest) ? latest : NaN;
}

export function canRepairRetainedCoverage(cluster, targetCategory, now = Date.now()) {
  if (targetCategory && cluster.smartCategory !== targetCategory) return false;
  if (!eligibleCoverageSize((cluster.relatedArticles?.length || 0) + 1)) return false;
  const age = now - getLatestClusterCoverageTime(cluster);
  return age > 72 * HOUR_MS && age <= 7 * DAY_MS;
}

function* buildPublicationClusterSteps({
  candidates,
  autoMergedClusters,
  reviewedClusters,
  reviewGroups,
  clusterVersionChanged,
  existingClusters,
  contentFilteredClusters = [],
  repartitionedClusters,
  isTargeted,
  targetCategory,
  storyIdRetentionClusters,
  storyRelationships = [],
  vectorOf
}) {
  const decisions = capturePrefilterDecisions();
  const integrated = yield* integrateReviewSteps(autoMergedClusters, reviewedClusters, reviewGroups);
  const rawGroups = [];
  for (const group of integrated) {
    const articles = yield* survivingArticleSteps(group.articles, decisions);
    if (articles.length) rawGroups.push({ ...group, articles });
    yield 'filterGroups';
  }
  candidates = yield* survivingArticleSteps(candidates, decisions);
  existingClusters = yield* survivingClusterSteps(existingClusters, buildCluster, decisions);
  yield* assertCandidateMembership(candidates, rawGroups);

  const repairedIds = new Map();
  for (const group of autoMergedClusters) {
    if (group.repairedHeadKey) repairedIds.set(group.repairedHeadKey, group.clusterId);
    yield 'indexRepairedStoryIds';
  }
  const preferredIds = new Map();
  const newClusters = [];
  for (const group of rawGroups) {
    const cluster = buildCluster(group.articles, { validated: true, verification: group.verification });
    if (cluster) {
      newClusters.push(cluster);
      if (repairedIds.size) {
        const head = group.articles.find(article => repairedIds.has(article.articleKey));
        if (head) preferredIds.set(cluster.link, repairedIds.get(head.articleKey));
      }
    }
    yield 'buildClusters';
  }
  const currentLinks = new Set();
  for (const article of candidates) {
    currentLinks.add(article.link);
    yield 'indexCandidateLinks';
  }

  const sevenDaysAgo = Date.now() - 7 * DAY_MS;
  let clusters = [];
  for (const source of [clusterVersionChanged ? [] : existingClusters, contentFilteredClusters]) {
    for (const cluster of source) {
      yield 'selectOldClusters';
      if (cluster?.link && currentLinks.has(cluster.link)) continue;
      if (Array.isArray(cluster?.relatedArticles) &&
          cluster.relatedArticles.some(article => article.link && currentLinks.has(article.link))) continue;
      const otherCategory = isTargeted && targetCategory && cluster.smartCategory !== targetCategory;
      if (!otherCategory && !(getLatestClusterCoverageTime(cluster) >= sevenDaysAgo)) continue;
      const repair = vectorOf && source === existingClusters && canRepairRetainedCoverage(cluster, targetCategory);
      let parts;
      if (source === existingClusters && repartitionedClusters?.has(cluster.link)) {
        const byDestination = new Map();
        for (const article of [cluster, ...(cluster.relatedArticles || [])]) {
          const destination = getSmartDestinationPartition(article) || getSmartDestinationPartition(cluster);
          if (!byDestination.has(destination)) byDestination.set(destination, []);
          byDestination.get(destination).push(article);
          yield 'partitionCorrectedCoverage';
        }
        if (byDestination.size > 1) parts = [...byDestination.values()];
      }
      if (!parts && repair) parts = yield* splitCoverageBridgeSteps([cluster, ...cluster.relatedArticles], vectorOf);
      if (parts) {
        for (const part of parts) {
          const child = buildCluster(part, { validated: true, verification: cluster.verification });
          preferredIds.set(child.link, part.includes(cluster) && cluster.clusterId ? cluster.clusterId : child.clusterId);
          clusters.push(child);
          yield 'buildRepairedRetainedCoverage';
        }
      } else {
        const cleaned = cleanStoredCluster(cluster);
        if (cleaned) clusters.push(cleaned);
      }
      yield 'repairOldClusters';
    }
  }
  for (const cluster of newClusters) {
    clusters.push(cluster);
    yield 'appendNewClusters';
  }

  // Preserve the native stable sort and its fallback for unparseable dates,
  // while avoiding repeated timestamp parsing in the comparator.
  const dates = new Map();
  for (const { pubDate } of clusters) {
    if (!dates.has(pubDate)) dates.set(pubDate, parsePublishedTimestamp(pubDate));
    yield 'parseClusterSortDates';
  }
  const sortDate = value => {
    const date = dates.get(value);
    return Number.isFinite(date) && date > 0 ? date : Date.now();
  };
  yield 'parseClusterSortDates';
  clusters.sort((left, right) =>
    Number(right.hotness || 0) - Number(left.hotness || 0) ||
    Number(right.sourceWeight || 1) - Number(left.sourceWeight || 1) ||
    sortDate(right.pubDate) - sortDate(left.pubDate)
  );
  yield 'sortClusters';

  clusters = yield* retainStoryIdSteps(clusters, storyIdRetentionClusters, preferredIds);
  const activeRelationships = [];
  if (storyRelationships.length) {
    const activeIds = new Set();
    for (const cluster of clusters) {
      activeIds.add(getArticleId(cluster));
      for (const article of cluster.relatedArticles || []) {
        activeIds.add(getArticleId(article));
        yield 'indexRelationshipArticles';
      }
      yield 'indexRelationshipArticles';
    }
    for (const relationship of storyRelationships) {
      if ((relationship.leftArticleIds || []).some(id => activeIds.has(id)) &&
          (relationship.rightArticleIds || []).some(id => activeIds.has(id))) {
        activeRelationships.push(relationship);
      }
      yield 'filterRelationships';
    }
  }

  clusters = yield* attachBroaderStorySteps(clusters, activeRelationships);

  const publishedIds = new Set();
  const membershipError = () => new Error('Final clustering snapshot failed membership validation; previous state retained.');
  for (const cluster of clusters) {
    for (const article of [cluster, ...(cluster.relatedArticles || [])]) {
      delete article._vec;
      const id = getArticleId(article);
      if (publishedIds.has(id)) throw membershipError();
      publishedIds.add(id);
      yield 'indexPublishedArticles';
    }
  }
  for (const article of candidates) {
    if (!publishedIds.has(getArticleId(article))) throw membershipError();
    yield 'validatePublishedCandidates';
  }

  return { clusters, currentLinks, storyRelationships: activeRelationships };
}

const buildPublicationClusterSnapshot = options => runSynchronously(buildPublicationClusterSteps(options));
const buildPublicationClusterSnapshotAsync = (options, yielder) => runYielding(buildPublicationClusterSteps(options), yielder);

function isActiveCluster(cluster, now = Date.now()) {
  const latestCoverageAt =
    getLatestClusterCoverageTime(cluster);

  if (!Number.isFinite(latestCoverageAt)) {
    return false;
  }

  return (
    now - latestCoverageAt <=
    72 * HOUR_MS
  );
}

function extractActiveClusterArticles(
  cluster
) {
  const latest =
    getLatestClusterCoverageTime(
      cluster
    );

  const clusterId =
    cluster.clusterId ||
    stableId(
      [...getClusterArticleLinks(cluster)]
        .sort()
        .join('|')
    );

  const representative = {
    ...cluster,
    isCluster: false,
    relatedArticles: undefined,
    _activeClusterId:
      clusterId,
    _activeClusterLatestAt:
      latest
  };

  const related =
    Array.isArray(
      cluster.relatedArticles
    )
      ? cluster.relatedArticles.map(
        article => ({
          ...article,
          smartCategory:
            article.smartCategory ||
            cluster.smartCategory,
          feedCategory:
            article.feedCategory ||
            cluster.feedCategory,
          domain:
            article.domain ||
            hostFromUrl(
              article.link
            ),
          sourceWeight:
            article.sourceWeight ||
            cluster.sourceWeight ||
            1,
          language:
            article.language ||
            detectArticleLanguage(
              article
            ),
          content:
            article.content || '',
          _activeClusterId:
            clusterId,
          _activeClusterLatestAt:
            latest
        })
      )
      : [];

  return [
    representative,
    ...related
  ].filter(
    article => article.link
  );
}

export { buildPublicationClusterSnapshot, buildPublicationClusterSnapshotAsync, isActiveCluster, extractActiveClusterArticles };
