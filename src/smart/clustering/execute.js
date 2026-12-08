import { performance } from 'node:perf_hooks';
import { requestClusterWorker } from './worker-request.js';
import { withLocalCompute } from '../../ai/local-compute.js';
import { getArticleId } from '../articles/identity.js';
import { SMART_CLUSTER_VERSION } from '../config.js';
import { EMBEDDING_CACHE_FILE } from '../embeddings/config.js';
import { isActiveCluster } from './publication-snapshot.js';
import { prepareIncrementalReviewGroupsAsync } from './review-groups.js';
import { createYielder } from '../../utils/yield-budget.js';

export async function clusterSmartCandidates({ candidates, existingClusters, repartitionedClusters, clusterVersionChanged, storedClusterVersion, existingClusterCountBeforeRebuild, clusterWorkerFactory, metrics, notify, options }) {
// Reuse one clustering worker for the lifetime of this Node process.
  // This is required because the old ONNX ARM64 native addon cannot
  // safely be unloaded and then loaded by a replacement Worker.
  const worker = clusterWorkerFactory();

  const yielder = createYielder();
  const reusableExistingClusters = [];
  if (!clusterVersionChanged) {
    for (const cluster of existingClusters) {
      // Importing the previous union would bypass the destination checks on new pairs.
      if (!repartitionedClusters?.has(cluster.link) && isActiveCluster(cluster)) reusableExistingClusters.push(cluster);
      const pause = yielder.maybeYield('selectReusableClusters');
      if (pause) await pause;
    }
  }

    console.log(
      '[HNSW VERSION CHECK]',
      JSON.stringify({
        storedClusterVersion,
        currentClusterVersion:
          SMART_CLUSTER_VERSION,
        clusterVersionChanged,
        storedClusters:
          existingClusterCountBeforeRebuild,
        reusableClusters:
          reusableExistingClusters.length,
        cleanRebuild:
          clusterVersionChanged
      })
    );

  let clusteringResult = await withLocalCompute(
    'xenova-clustering',
    () => requestClusterWorker(worker, {
      type: 'cluster',
      compactResult: true,
      mode:
        process.env.SMART_CLUSTERING_MODE ||
        'incremental-hnsw',
      articles: candidates,
      existingClusters:
        reusableExistingClusters,
      cachePath:
        EMBEDDING_CACHE_FILE
    }, progress => {
        if (progress.embeddingsReused !== undefined) Object.assign(metrics, { embeddingsReused: progress.embeddingsReused, embeddingsGenerated: progress.embeddingsGenerated });
        notify(
          progress.phase === 'embeddings' ? 'smart-embeddings' : 'smart-matching',
          progress.phase === 'embeddings' ? 'Generating embeddings…' : 'Matching stories…',
          {
            ...progress,
            ...(Number.isFinite(Number(progress.current))
              ? { current: Number(progress.current) }
              : {}),
            ...(Number.isFinite(Number(progress.total))
              ? { total: Number(progress.total) }
              : {})
          }
        );
    })
  );
  const rebindStarted = performance.now();
  yielder.reset();
  Object.assign(metrics, clusteringResult.metrics || {});
  const canonicalArticleById = new Map();
  for (const article of candidates) {
    canonicalArticleById.set(getArticleId(article), article);
    const pause = yielder.maybeYield('indexWorkerCandidates');
    if (pause) await pause;
  }

  async function rebindWorkerGroups(groups) {
    const rebound = [];
    for (const group of Array.isArray(groups) ? groups : []) {
      const articles = [];
      for (const article of Array.isArray(group?.articles) ? group.articles : []) {
        const id = typeof article === 'string' ? article : getArticleId(article);
        const canonical = canonicalArticleById.get(id);
        if (!canonical) throw new Error(`Clustering worker returned unknown article ${id}`);
        articles.push(canonical);
        const pause = yielder.maybeYield('rebindWorkerArticles');
        if (pause) await pause;
      }
      rebound.push({ ...group, articles });
      const pause = yielder.maybeYield('rebindWorkerGroups');
      if (pause) await pause;
    }
    return rebound;
  }

  const autoMergedClusters = await rebindWorkerGroups(clusteringResult.autoMergedClusters);
  const ambiguousGroups = await rebindWorkerGroups(clusteringResult.ambiguousGroups);
  canonicalArticleById.clear();

  clusteringResult = null;

  const memory =
    process.memoryUsage();
  console.log(
    '[SMART MEMORY] post-clustering',
    JSON.stringify({
      rssMB:
        Math.round(memory.rss / 1024 / 1024),
      heapUsedMB:
        Math.round(memory.heapUsed / 1024 / 1024),
      heapTotalMB:
        Math.round(memory.heapTotal / 1024 / 1024)
    })
  );

  const prepareStarted = performance.now();
  const ambiguousGroupCount = ambiguousGroups.length;
  const reviewGroups = await prepareIncrementalReviewGroupsAsync(ambiguousGroups, autoMergedClusters, yielder);
  metrics.ambiguousGroups = reviewGroups.length;
  metrics.fullGroupRepartitions = 0;
  for (const group of reviewGroups) {
    if (group.fullRepartition) metrics.fullGroupRepartitions++;
    const pause = yielder.maybeYield('countReviewRepartitions');
    if (pause) await pause;
  }

  yielder.observe('prepareReviewGroups');
  const clusteringSteps = {
    rebind: prepareStarted - rebindStarted,
    reviewPrep: performance.now() - prepareStarted,
    longest: yielder.longest
  };
  return { autoMergedClusters, reviewGroups, ambiguousGroupCount, clusteringSteps };
}
