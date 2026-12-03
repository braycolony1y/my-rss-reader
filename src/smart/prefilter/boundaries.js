import { articleIdentity } from './identity.js';
import { rawAllowedDestinations } from '../../ranking/destinations.js';
import { FILTER_VERSION, prefilterEnabled } from './policy.js';
import { FILTER_POLICY_REVISION } from './retired-reasons.js';
import { getPrefilterStore, evaluateCandidate, fullyExcluded, stampDecisions } from './state.js';
import { runYielding } from '../../utils/yield-budget.js';

export const prefilterConfiguration = () => prefilterEnabled() ? [FILTER_VERSION, FILTER_POLICY_REVISION] : [];
export async function preparePrefilterCandidates({ db, articles, sources, metrics }) {
  if (!prefilterEnabled()) return articles;
  const store = await getPrefilterStore(db, metrics);
  const kept = [];
  for (let index = 0; index < articles.length; index++) {
    if (index > 0 && index % 200 === 0) {
      await new Promise(resolve => setImmediate(resolve));
      if (metrics) store.metrics = metrics;
    }
    const original = articles[index];
    const article = { ...original };
    evaluateCandidate(store, article, rawAllowedDestinations(article, sources));
    if (!fullyExcluded(article)) kept.push(article);
    else {
      metrics.prefilterEmbeddingsAvoided = (metrics.prefilterEmbeddingsAvoided || 0) + 1;
      metrics.prefilterClusterInputsAvoided = (metrics.prefilterClusterInputsAvoided || 0) + 1;
    }
  }
  await store.persist();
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

export async function hydrateStoredClusters(db, clusters, sources) {
  if (!prefilterEnabled()) return clusters;
  const store = await getPrefilterStore(db);
  for (const cluster of clusters) {
    for (const article of [cluster, ...(cluster.relatedArticles || [])]) {
      // Binding only; no rule evaluation or reusable-title search at a later boundary.
      const identity = articleIdentity(article);
      const record = store.records.get(identity.key);
      if (!record) continue;
      article.smartTopPrefilterKey = identity.key;
      article.smartTopPrefilterSections = rawAllowedDestinations(article, sources);
      article.smartTopPrefilter = record.decisions;
    }
  }
  return clusters;
}
