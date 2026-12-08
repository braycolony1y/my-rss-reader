import { performance } from 'node:perf_hooks';
import { buildPublicationClusterSnapshotAsync, canRepairRetainedCoverage } from '../clustering/publication-snapshot.js';
import { mergeRelationshipSteps } from '../clustering/relationships.js';
import { resolveAmbiguousGroupsAsync } from '../clustering/resolver.js';
import { pruneReviewGroup } from '../prefilter/boundaries.js';
import { stringifyArrayChunked } from '../persistence/stringify-chunked.js';
import { getSharedVectorStore } from '../../ranking/vector-store.js';
import { createYielder, runYielding } from '../../utils/yield-budget.js';

// Resolves ambiguous groups deterministically, then builds the final cluster snapshot.
export async function resolveSmartCandidates(context) {
  let { candidates, autoMergedClusters, reviewGroups, clusterVersionChanged, existingClusters, contentFilteredClusters, repartitionedClusters, isTargeted, targetCategory, storyIdRetentionClusters, storedStoryRelationships, metrics, ambiguousGroupCount, clusteringSteps, notify, vectors = getSharedVectorStore() } = context;
  context = null;
  const yielder = createYielder();
  const duration = (label, ms) => `${label}=${ms.toFixed(1)}ms`;
  const durations = clusteringSteps
    ? [duration('rebind', clusteringSteps.rebind), duration('reviewPrep', clusteringSteps.reviewPrep)]
    : [];

  async function step(label, work) {
    const started = performance.now();
    try {
      return await work();
    } finally {
      durations.push(duration(label, performance.now() - started));
      await yielder.maybeYield(label, true);
    }
  }

  try {
    // The worker persisted the vectors. Warm the same process-wide store used for ranking.
    await step('warm', async () => {
      const articles = [];
      for (const group of reviewGroups) {
        for (const article of group.reviewUniverse || group.articles) {
          articles.push(article);
          const pause = yielder.maybeYield('collectReviewArticles');
          if (pause) await pause;
        }
      }
      for (const cluster of existingClusters) {
        if (canRepairRetainedCoverage(cluster, targetCategory)) articles.push(cluster, ...cluster.relatedArticles);
        const pause = yielder.maybeYield('collectRetainedCoverage');
        if (pause) await pause;
      }
      if (vectors.warmAsync) {
        await vectors.warmAsync(articles, yielder);
      } else {
        const loading = vectors.warm(articles);
        yielder.observe('startVectorWarm');
        try { await loading; }
        finally { yielder.reset(); }
      }
    });
    await step('prune', async () => {
      for (const group of reviewGroups) {
        pruneReviewGroup(group);
        const pause = yielder.maybeYield('pruneReviewGroup');
        if (pause) await pause;
      }
    });
    const reviewResult = await step('resolver', () =>
      resolveAmbiguousGroupsAsync(reviewGroups, { vectorOf: article => article._vec || vectors.get(article) }, yielder)
    );
    notify?.('smart-resolve', `Resolved ${reviewResult.ambiguousGroupsTotal} ambiguous groups · ${reviewResult.mergedComponentPairs} merged on strong evidence`, {
      current: reviewResult.ambiguousGroupsTotal, total: reviewResult.ambiguousGroupsTotal
    });

    metrics.ambiguousGroupsResolved = reviewResult.ambiguousGroupsMerged;
    metrics.mergedComponentPairs = reviewResult.mergedComponentPairs;
    metrics.unresolvedAmbiguousGroups = reviewResult.ambiguousGroupsKeptSeparate;
    await yielder.maybeYield('notifyResolverProgress', true);

    const mergedStoryRelationships = await step('relationships', () =>
      runYielding(mergeRelationshipSteps(storedStoryRelationships, reviewResult.storyRelationships || []), yielder)
    );
    const { clusters, currentLinks, storyRelationships: storyRelationshipsForSnapshot } = await step('snapshot', () =>
      buildPublicationClusterSnapshotAsync({
        candidates,
        autoMergedClusters,
        reviewedClusters: reviewResult.clusters,
        reviewGroups,
        clusterVersionChanged,
        existingClusters,
        contentFilteredClusters,
        repartitionedClusters,
        isTargeted,
        targetCategory,
        storyIdRetentionClusters,
        storyRelationships: mergedStoryRelationships,
        vectorOf: article => article._vec || vectors.get(article)
      }, yielder)
    );

    const candidateCountForCompleted = candidates.length;
    const autoMergedClusterCountForCompleted = autoMergedClusters.length;
    const smartClusteringInputsJson = await step('inputs', async () => {
      const inputs = [];
      for (const article of candidates) {
        inputs.push({ articleKey: article.articleKey, contentHash: article.contentHash });
        const pause = yielder.maybeYield('projectClusteringInputs');
        if (pause) await pause;
      }
      return stringifyArrayChunked(inputs, undefined, yielder);
    });

    // Release overlapping input graphs before the publication stage persists the result.
    reviewResult.clusters.length = 0;
    autoMergedClusters.length = 0;
    reviewGroups.length = 0;
    candidates.length = 0;
    autoMergedClusters = reviewGroups = candidates = storyIdRetentionClusters = existingClusters = null;

    const memory = process.memoryUsage();
    const mb = bytes => Math.round(bytes / 1024 / 1024);
    console.log('[SMART MEMORY] post-resolve', JSON.stringify({
      rssMB: mb(memory.rss),
      heapUsedMB: mb(memory.heapUsed),
      heapTotalMB: mb(memory.heapTotal)
    }));
    yielder.observe('releaseResolveInputs');

    return { clusters, currentLinks, storyRelationshipsForSnapshot, candidateCountForCompleted, autoMergedClusterCountForCompleted, smartClusteringInputsJson, reviewResult, ambiguousGroupCount };
  } finally {
    const longest = clusteringSteps?.longest;
    const { label, ms } = longest?.ms > yielder.longest.ms ? longest : yielder.longest;
    console.log(`[SMART RESOLVE STEPS] ${durations.join(' ')} longestSync=${label || 'n/a'}:${ms.toFixed(1)}ms`);
  }
}
