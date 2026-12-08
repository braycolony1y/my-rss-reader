import { articleIdentity } from './identity.js';
import { rawAllowedDestinations } from '../../ranking/destinations.js';
import { FILTER_VERSION, prefilterEnabled } from './policy.js';
import { FILTER_POLICY_REVISION } from './retired-reasons.js';
import { getPrefilterStore, evaluateCandidate, fullyExcluded, stampDecisions } from './state.js';
import { createYielder, runYielding } from '../../utils/yield-budget.js';

export const prefilterConfiguration = () => prefilterEnabled() ? [FILTER_VERSION, FILTER_POLICY_REVISION] : [];
export async function preparePrefilterCandidates({ db, articles, sources, metrics }, yielder = createYielder()) {
  if (!prefilterEnabled()) return articles;
  yielder.observe('loadPrefilterStore');
  const store = await getPrefilterStore(db, metrics, yielder);
  yielder.reset();
  const kept = [];
  for (const original of articles) {
    const article = { ...original };
    evaluateCandidate(store, article, rawAllowedDestinations(article, sources));
    if (!fullyExcluded(article)) kept.push(article);
    else {
      metrics.prefilterEmbeddingsAvoided = (metrics.prefilterEmbeddingsAvoided || 0) + 1;
      metrics.prefilterClusterInputsAvoided = (metrics.prefilterClusterInputsAvoided || 0) + 1;
    }
    const pause = yielder.maybeYield('prefilterCandidates');
    if (pause) await pause;
  }
  yielder.observe('prefilterCandidates');
  await store.persist(yielder);
  yielder.reset();
  return kept;
}
export function survivingArticles(articles, decisions) {
  if (!prefilterEnabled()) return articles;
  return articles.filter(article => !fullyExcluded(article, decisions)).map(article => stampDecisions(article, decisions));
}
export function* survivingArticleSteps(articles, decisions) {
  if (!prefilterEnabled()) return articles;
  const kept = [];
  for (const article of articles) {
    if (!fullyExcluded(article, decisions)) kept.push(article);
    yield 'filterArticles';
  }
  for (const article of kept) {
    stampDecisions(article, decisions);
    yield 'stampArticleDecisions';
  }
  return kept;
}
export function survivingGroups(groups) {
  return groups.map(group => ({ ...group, articles: survivingArticles(group.articles) })).filter(group => group.articles.length);
}
function survivingCluster(cluster, rebuild, decisions) {
  const original = [cluster, ...(cluster.relatedArticles || [])];
  const kept = survivingArticles(original, decisions);
  if (!kept.length) return null;
  if (kept.length === original.length) return cluster;
  const rebuilt = rebuild(kept, { validated: true, verification: cluster.verification });
  return rebuilt ? { ...rebuilt, clusterId: cluster.clusterId } : null;
}
export function survivingClusters(clusters, rebuild) {
  return clusters.map(cluster => survivingCluster(cluster, rebuild)).filter(Boolean);
}
export function* survivingClusterSteps(clusters, rebuild, decisions) {
  const kept = [];
  for (const original of clusters) {
    const cluster = survivingCluster(original, rebuild, decisions);
    if (cluster) kept.push(cluster);
    yield 'filterClusters';
  }
  return kept;
}
export function survivingClustersAsync(clusters, rebuild, yielder) {
  return runYielding(survivingClusterSteps(clusters, rebuild), yielder);
}
export function pruneReviewGroup(group) {
  group.articles = survivingArticles(group.articles || []);
  if (group.reviewUniverse) group.reviewUniverse = survivingArticles(group.reviewUniverse);
  if (group.deferredComponents) group.deferredComponents = group.deferredComponents.map(articles => survivingArticles(articles)).filter(items => items.length);
  return group;
}

export async function hydrateStoredClusters(db, clusters, sources, yielder = createYielder()) {
  if (!prefilterEnabled()) return clusters;
  yielder.observe('loadStoredClusterDecisions');
  const store = await getPrefilterStore(db, null, yielder);
  yielder.reset();
  const hydrated = [];
  for (const stored of clusters) {
    const cluster = { ...stored };
    const articles = [cluster];
    if (Array.isArray(stored.relatedArticles)) {
      cluster.relatedArticles = [];
      for (const member of stored.relatedArticles) {
        const article = { ...member };
        cluster.relatedArticles.push(article);
        articles.push(article);
        const pause = yielder.maybeYield('copyStoredClusterMembers');
        if (pause) await pause;
      }
    }
    for (const article of articles) {
      // Binding only; no rule evaluation or reusable-title search at a later boundary.
      const identity = articleIdentity(article);
      const record = store.records.get(identity.key);
      if (record) article.smartTopPrefilterKey = identity.key;
      if (record || article.smartTopPrefilterSections) article.smartTopPrefilterSections = rawAllowedDestinations(article, sources);
      if (record) {
        article.smartTopPrefilter = { ...record.decisions };
      }
      const pause = yielder.maybeYield('hydrateStoredClusters');
      if (pause) await pause;
    }
    hydrated.push(cluster);
  }
  return hydrated;
}
