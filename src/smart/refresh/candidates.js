import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { buildCluster, cleanStoredCluster } from '../clustering/cluster.js';
import { sourceWorkView } from '../prefilter/source-work.js';
import { preparePrefilterCandidates, prefilterConfiguration, hydrateStoredClusters, survivingClustersAsync } from '../prefilter/boundaries.js';
import { normalizeBlockedKeywordEntries, articleContentFilterMatches } from '../../filters/content-filter.js';
import { storyMembers } from '../../articles/story-ranking.js';
import { NormalizedSet, hasArticleState, normalizeStateUrl } from '../../utils/article-utils.js';
import { isInvestingComSource } from '../articles/categories.js';
import { stableId, stableIdPartSteps, getArticleId } from '../articles/identity.js';
import { detectArticleLanguage } from '../articles/language.js';
import { normalizeArticle } from '../articles/normalize.js';
import { isActiveCluster, extractActiveClusterArticles } from '../clustering/publication-snapshot.js';
import { SMART_CLUSTER_VERSION, SMART_NEWS_CLUSTER_CONFIG, HOUR_MS } from '../config.js';
import { parsePublishedTimestamp, toVietnamIso } from '../dates/publication-time.js';
import { EMBEDDING_MODEL, EMBEDDING_CACHE_VERSION } from '../embeddings/config.js';
import { buildEmbeddingText } from '../embeddings/index.js';
import { fetchInBatches } from '../sources/fetch.js';
import { fetchSmartSourceForRefresh } from '../sources/manual-fetch.js';
import { canonicalSourceUrl, isExcludedFromSmart } from '../sources/identity.js';
import { countSmartSources } from '../sources/normalize.js';
import { dedupeGoogleNewsWrapperSteps } from '../sources/wrappers.js';
import { RESOLVER_CONFIG } from '../clustering/resolver.js';
import { stringifyArrayParts } from '../persistence/stringify-chunked.js';
import { createYielder, runYielding } from '../../utils/yield-budget.js';
import { canReuseSmartSnapshot } from './reuse-policy.js';
import { previousSmartArticles } from './stored-inputs.js';

const corpusRead = { type: 'json', shared: true, chunked: true };

function* candidateSignatureSteps(candidates) {
  const runSize = 2048;
  let parts = [];
  for (let offset = 0; offset < candidates.length; offset += runSize) {
    const run = [];
    for (let index = offset; index < Math.min(offset + runSize, candidates.length); index++) {
      const article = candidates[index];
      run.push([article.link, article.title, article.pubDate, article.contentHash,
        article.smartCategory, article.language, article.region].join('|'));
      yield 'buildSignatureRows';
    }
    run.sort();
    parts.push(...run);
    yield 'sortSignatureRows';
  }
  if (parts.length > runSize) {
    let merged = new Array(parts.length);
    // The default string sort compares UTF-16 code units, as does <= here.
    for (let width = runSize; width < parts.length; width *= 2) {
      for (let start = 0; start < parts.length; start += 2 * width) {
        const middle = Math.min(start + width, parts.length);
        const end = Math.min(middle + width, parts.length);
        let left = start, right = middle;
        for (let index = start; index < end; index++) {
          merged[index] = right === end || (left < middle && parts[left] <= parts[right])
            ? parts[left++] : parts[right++];
          yield 'mergeSignatureRows';
        }
      }
      [parts, merged] = [merged, parts];
    }
  }
  return yield* stableIdPartSteps(parts, '\n');
}

export async function prepareSmartCandidates(context, yielder = createYielder()) {
  const duration = (label, ms) => `${label}=${ms.toFixed(1)}ms`;
  const durations = [];

  async function step(label, work) {
    const started = performance.now();
    try {
      return await work();
    } finally {
      durations.push(duration(label, performance.now() - started));
      await yielder.maybeYield(label, true);
    }
  }

  // A DB or network wait contributes to the step duration, but is outside the
  // synchronous interval we track.
  async function wait(label, pending) {
    yielder.observe(label);
    try { return await pending; }
    finally { yielder.reset(); }
  }

  try {
    return await prepareCandidates(context, yielder, step, wait);
  } finally {
    const { label, ms } = yielder.longest;
    console.log(`[SMART PREPARE STEPS] ${durations.join(' ')} longestSync=${label || 'n/a'}:${ms.toFixed(1)}ms`);
  }
}

async function prepareCandidates({ db, smartSources, getSettings, setStatus, getProgress, notify, metrics, options, isTargeted, targetCategory, startedAt, helpers, headers, setAttemptedState }, yielder, step, wait) {
  const sourceCounts = countSmartSources(smartSources);
  notify('smart-starting', isTargeted ? `Loading Smart sources for ${targetCategory}…` : 'Loading Smart source configuration…');

  await step('status', async () => {
    const previousStatus = await wait('readPreviousStatus', db.get('smartStatus', { type: 'json' })) || {};
    await wait('setRefreshingStatus', setStatus({ ...previousStatus, state: 'refreshing', startedAt, progress: getProgress() }));
  });

  const sourcesToFetch = isTargeted
    ? smartSources.filter(source => source.category === targetCategory &&
      (targetCategory !== 'tech' || !isInvestingComSource(source)))
    : smartSources;
  let previousHidden = await step('previousRaw', () => wait('readPreviousRaw', previousSmartArticles(db, isTargeted)));
  let sourceResults = await step('fetch', () => wait('fetchSources', fetchInBatches(
    sourcesToFetch, 16,
    source => fetchSmartSourceForRefresh(source, helpers.fastParseRSS, headers, options.manualRefreshScopes),
    progress => notify(progress.stage, progress.message, {
      ...progress,
      percent: progress.total ? Math.round(progress.current / progress.total * 100) : 0
    })
  )));

  await step('sourceWork', async () => {
    const sourceWork = await sourceWorkView(db, sourceResults, smartSources, metrics, yielder);
    if (typeof helpers.resolveSmartArticleDestinations === 'function') {
      notify('smart-resolving', 'Resolving publisher links and thumbnails…');
      await wait('resolveDestinations', helpers.resolveSmartArticleDestinations(sourceWork));
    }
  });

  let fetchedArticles = [];
  const sourceErrors = [];
  await step('collectSources', async () => {
    for (const result of sourceResults) {
      for (const article of result.articles || []) {
        fetchedArticles.push(article);
        const pause = yielder.maybeYield('collectFetchedArticles');
        if (pause) await pause;
      }
      if (!result.ok) sourceErrors.push({ title: result.source.title, url: result.source.url, error: result.error });
    }
    await wait('observeCacheArticles', helpers.observeCacheArticles?.(fetchedArticles));
  });
  const successfulSourceCount = sourceResults.length - sourceErrors.length;
  sourceResults = null;

  // The dedicated background source loop handles OpenCLI body prefetch.
  let hiddenArticles = await step('rawSnapshot', async () => {
    let articles = fetchedArticles;
    if (isTargeted) {
      articles = [];
      for (const article of previousHidden) {
        if (article.smartCategory !== targetCategory) articles.push(article);
        const pause = yielder.maybeYield('retainOtherCategories');
        if (pause) await pause;
      }
      for (const article of fetchedArticles) {
        articles.push(article);
        const pause = yielder.maybeYield('appendFetchedArticles');
        if (pause) await pause;
      }
    }
    if (articles.length) {
      const parts = await stringifyArrayParts(articles, yielder);
      await wait('persistRawArticles', db.putJsonParts
        ? db.putJsonParts('smartRawArticles', parts)
        : db.put('smartRawArticles', parts.join('')));
    }
    return articles;
  });
  previousHidden = fetchedArticles = null;
  const hiddenArticleCount = hiddenArticles.length;

  let existingArticles = await step('readArticles', () => wait('readArticles', db.get('articles', corpusRead))) || [];
  let existingClusters = await step('readClusters', () => wait('readClusters', db.get('smartClusters', corpusRead))) || [];
  const previousReviewState = await step('readReviewState', () =>
    wait('readReviewState', db.get('smartDeferredReviewGroups', { type: 'json' }))) || {};
  const storedStoryRelationships = previousReviewState.algorithmVersion === SMART_CLUSTER_VERSION &&
    Array.isArray(previousReviewState.relationships) ? previousReviewState.relationships : [];

  const { settings, dynamicExcludedUrls, blockedKeywordEntries, comparisonCutoff } = await step('filterConfiguration', async () => {
    const feeds = await wait('readFeeds', db.get('feeds', { type: 'json', shared: true })) || [];
    const settings = await wait('readSettings', getSettings());
    const excludedFeedCategories = Array.isArray(settings.excludedFeedCategories) ? settings.excludedFeedCategories : [];
    const dynamicExcludedUrls = new Set();
    for (const feed of feeds) {
      if (feed.excludeFromSmart || excludedFeedCategories.includes(feed.category)) {
        dynamicExcludedUrls.add(canonicalSourceUrl(feed.url, true));
      }
      const pause = yielder.maybeYield('excludeFeedUrls');
      if (pause) await pause;
    }
    const comparisonCutoff = Date.now() - SMART_NEWS_CLUSTER_CONFIG.comparisonWindowHours * HOUR_MS;
    const blockedKeywordEntries = normalizeBlockedKeywordEntries(
      await wait('readBlockedKeywords', db.get('blockedArticleKeywords', { type: 'json', shared: true }))
    );
    return { settings, dynamicExcludedUrls, blockedKeywordEntries, comparisonCutoff };
  });

  const contentFilteredClusters = [];
  const contentFilteredMembers = new NormalizedSet();
  let articleMap = new Map();
  await step('storedCoverage', async () => {
    const clustersForClustering = [];
    for (const cluster of existingClusters) {
      const cleaned = cluster.relatedArticles?.length && articleContentFilterMatches(cluster, blockedKeywordEntries)
        ? cleanStoredCluster(cluster) : null;
      if (cleaned?.relatedArticles.length) {
        // Keep the stored lead so this gate cannot turn its coverage into new stories.
        contentFilteredClusters.push(cleaned);
        for (const article of storyMembers(cleaned)) {
          for (const link of [article.link, article.originalLink]) {
            const normalized = normalizeStateUrl(link);
            if (normalized) contentFilteredMembers.add(normalized);
          }
          const pause = yielder.maybeYield('indexFilteredMembers');
          if (pause) await pause;
        }
      } else {
        clustersForClustering.push(cluster);
        if (isActiveCluster(cluster)) {
          for (const article of extractActiveClusterArticles(cluster)) {
            if (!isExcludedFromSmart(article, dynamicExcludedUrls) &&
                (!article.hiddenSmartSource || smartSources.some(source => source.url === article.feedUrl))) {
              articleMap.set(article.link, article);
            }
            const pause = yielder.maybeYield('collectActiveCoverage');
            if (pause) await pause;
          }
        }
      }
      const pause = yielder.maybeYield('scanStoredClusters');
      if (pause) await pause;
    }
    if (contentFilteredClusters.length) existingClusters = clustersForClustering;
  });

  await step('normalizeCandidates', async () => {
    for (const article of existingArticles) {
      if (article.link && parsePublishedTimestamp(article.pubDate) >= comparisonCutoff &&
          !isExcludedFromSmart(article, dynamicExcludedUrls)) {
        const normalized = normalizeArticle(article);
        if (normalized.link) articleMap.set(normalized.link, normalized);
      }
      const pause = yielder.maybeYield('normalizeFeedArticles');
      if (pause) await pause;
    }
    for (const original of hiddenArticles) {
      const article = normalizeArticle(original);
      if (article.link && parsePublishedTimestamp(article.pubDate) >= comparisonCutoff &&
          !isExcludedFromSmart(article, dynamicExcludedUrls)) articleMap.set(article.link, article);
      const pause = yielder.maybeYield('normalizeHiddenArticles');
      if (pause) await pause;
    }
  });
  existingArticles = hiddenArticles = null;

  let rawCandidates = await step('dedupeWrappers', () =>
    runYielding(dedupeGoogleNewsWrapperSteps([...articleMap.values()]), yielder));
  articleMap.clear();
  articleMap = null;

  // CONTENT_FILTER_HEAVY_GATE_V2
  // Keep matches in the raw stores, but exclude them from hashing and clustering.
  await step('contentFilter', async () => {
    if (!blockedKeywordEntries.length) return;
    const kept = [];
    for (const article of rawCandidates) {
      if (!hasArticleState(contentFilteredMembers, article) &&
          !articleContentFilterMatches(article, blockedKeywordEntries)) kept.push(article);
      const pause = yielder.maybeYield('filterCandidateContent');
      if (pause) await pause;
    }
    const currentSkipped = rawCandidates.length - kept.length;
    rawCandidates = kept;
    if (currentSkipped > 0) {
      console.log('[CONTENT FILTER] Smart heavy-work gate', JSON.stringify({
        keywordCount: blockedKeywordEntries.length, currentSkipped, previousSkipped: 0,
        heavyCandidatesRemaining: rawCandidates.length
      }));
    }
  });
  contentFilteredMembers.clear();

  rawCandidates = await step('prefilter', () =>
    preparePrefilterCandidates({ db, articles: rawCandidates, sources: smartSources, metrics }, yielder));
  existingClusters = await step('hydrateClusters', () => hydrateStoredClusters(db, existingClusters, smartSources, yielder));
  existingClusters = await step('survivingClusters', () => survivingClustersAsync(existingClusters, buildCluster, yielder));

  const previousArticleMap = await step('previousInputs', async () => {
    // Stored inputs may only have a key and hash. Legacy raw articles are the fallback.
    const previousRawArticles = await wait('readPreviousInputs', db.get('smartClusteringInputs', corpusRead))
      || await wait('readFallbackRaw', db.get('smartRawArticles', corpusRead)) || [];
    const byKey = new Map();
    for (const article of previousRawArticles) {
      if (article.articleKey) byKey.set(article.articleKey, article);
      const pause = yielder.maybeYield('indexPreviousInputs');
      if (pause) await pause;
    }
    return byKey;
  });

  const candidates = await step('hashCandidates', async () => {
    const candidates = [];
    const matchedKeys = new Set();
    for (const article of rawCandidates) {
      if (!article.articleKey) {
        article.articleKey = article.link || `${article.sourceTitle || 'Unknown'}:${article.guid || article.id || ''}`;
      }
      // Preserve the exact stored verification input and property order.
      article.contentHash = createHash('sha256').update(JSON.stringify({
        embedding: buildEmbeddingText(article),
        verification: [{ id: getArticleId(article), title: article.title,
          description: String(article.content || '').slice(0, 600), source: article.feedTitle,
          domain: article.domain, language: article.language || detectArticleLanguage(article),
          category: article.smartCategory, publishedAt: article.pubDate }],
        category: article.smartCategory, region: article.region
      })).digest('hex');
      const previous = previousArticleMap.get(article.articleKey);
      article._status = previous ? (previous.contentHash === article.contentHash ? 'UNCHANGED' : 'MODIFIED') : 'NEW';
      metrics[article._status === 'NEW' ? 'newArticles' : article._status === 'MODIFIED' ? 'modifiedArticles' : 'unchangedArticles']++;
      if (previous) matchedKeys.add(article.articleKey);
      candidates.push(article);
      const pause = yielder.maybeYield('computeContentHash');
      if (pause) await pause;
    }
    metrics.removedArticles = previousArticleMap.size - matchedKeys.size;
    return candidates;
  });
  rawCandidates = null;
  metrics.articlesChecked = candidates.length;
  previousArticleMap.clear();

  notify('smart-checking', 'Checking for changes…');
  const currentSignature = await step('candidateSignature', () => runYielding(candidateSignatureSteps(candidates), yielder));

  const { currentAiConfiguration, outcome } = await step('checkReuse', async () => {
    const previousSignature = await wait('readPreviousSignature', db.get('smartCandidateSignature')) || '';
    const sourceSignature = stableId(smartSources.map(source => [
      source.url, source.category, source.region, source.weight, source.enabled, JSON.stringify(source.fetchMethods || [])
    ].join('|')).sort().join('\n'));
    const currentAiConfiguration = [
      EMBEDDING_MODEL, EMBEDDING_CACHE_VERSION, 'deterministic-resolver-v2', JSON.stringify(RESOLVER_CONFIG),
      SMART_CLUSTER_VERSION, ...prefilterConfiguration(), sourceSignature, JSON.stringify(settings),
      [...dynamicExcludedUrls].sort().join(',')
    ].join('|');
    const previousAiConfiguration = await wait('readPreviousConfig', db.get('smartAiConfig')) || '';

    const attemptedState = { signature: currentSignature, configuration: currentAiConfiguration };
    setAttemptedState(attemptedState);
    const failedAttempt = await wait('readFailedAttempt', db.get('smartClusteringFailedAttempt', { type: 'json' }));
    if (!options.forceRebuild && failedAttempt && Object.keys(attemptedState).every(key => attemptedState[key] === failedAttempt[key])) {
      metrics.unresolvedAmbiguousGroups = failedAttempt.unresolvedAmbiguousGroups || 1;
      notify('smart-error', 'Unresolved matches unchanged; previous clusters retained. Use Force Rebuild to retry.', { failed: true });
      return { outcome: { ok: false, skipped: true, reason: 'unchanged_failed_verification', metrics } };
    }

    if (await wait('checkReusableSnapshot', canReuseSmartSnapshot({ forceRebuild: options.forceRebuild, currentSignature,
      previousSignature, previousAiConfiguration, aiConfiguration: currentAiConfiguration, db }))) {
      metrics.embeddingsReused = candidates.length;
      metrics.existingMembershipsReused = candidates.length;
      notify('smart-ready', 'No article changes; existing Smart clusters were reused.');
      const completed = {
        state: 'ready', startedAt, completedAt: toVietnamIso(Date.now()), sourceCounts,
        candidateCount: candidates.length, clusterCount: existingClusters.length,
        newArticleCount: 0, metrics, progress: getProgress()
      };
      await wait('setReadyStatus', setStatus(completed));
      return { outcome: { ok: true, skipped: true, ...completed } };
    }
    return { currentAiConfiguration };
  });
  if (outcome) return { outcome };

  notify('smart-embeddings', 'Generating embeddings…', { current: 0, total: candidates.length, percent: 0 });

  const embeddingIdentity = `${EMBEDDING_MODEL}:${EMBEDDING_CACHE_VERSION}`;
  const { storedClusterVersion, clusterVersionChanged } = await step('rebuildPolicy', async () => {
    const storedClusterVersion = await wait('readClusterVersion', db.get('smartClusteringAlgorithmVersion')) || '';
    const previousEmbeddingIdentity = await wait('readEmbeddingIdentity', db.get('smartEmbeddingIdentity'));
    const embeddingPolicyChanged = previousEmbeddingIdentity !== embeddingIdentity;
    const clusterVersionChanged = options.forceRebuild || storedClusterVersion !== SMART_CLUSTER_VERSION || embeddingPolicyChanged;
    metrics.rebuildReason = options.forceRebuild ? 'explicit_force_rebuild' : storedClusterVersion !== SMART_CLUSTER_VERSION
      ? 'clustering_policy_version_changed' : embeddingPolicyChanged ? 'embedding_policy_changed' : null;
    console.log('[SMART REBUILD]', JSON.stringify({ rebuild_reason: metrics.rebuildReason }));
    return { storedClusterVersion, clusterVersionChanged };
  });

  const existingClusterCountBeforeRebuild = existingClusters.length;
  let storyIdRetentionClusters = existingClusters;
  if (clusterVersionChanged) {
    // The story-ID pass needs only previous IDs and member links.
    storyIdRetentionClusters = await step('retainStoryIds', async () => {
      const retained = [];
      for (const cluster of existingClusters) {
        if (cluster?.clusterId) {
          const relatedArticles = [];
          if (Array.isArray(cluster.relatedArticles)) {
            for (const article of cluster.relatedArticles) {
              relatedArticles.push({ link: article.link });
              const pause = yielder.maybeYield('projectStoredMembers');
              if (pause) await pause;
            }
          }
          retained.push({ clusterId: cluster.clusterId, link: cluster.link, relatedArticles });
        }
        const pause = yielder.maybeYield('projectStoredClusters');
        if (pause) await pause;
      }
      return retained;
    });
    existingClusters = [];
  }

  const memory = process.memoryUsage();
  console.log('[SMART MEMORY] pre-clustering-release', JSON.stringify({
    rssMB: Math.round(memory.rss / 1024 / 1024),
    heapUsedMB: Math.round(memory.heapUsed / 1024 / 1024),
    heapTotalMB: Math.round(memory.heapTotal / 1024 / 1024),
    cleanRebuild: clusterVersionChanged
  }));
  yielder.observe('releasePrepareInputs');

  return { candidates, existingClusters, contentFilteredClusters, storyIdRetentionClusters, sourceCounts, sourceErrors,
    successfulSourceCount, hiddenArticleCount, currentSignature, aiConfiguration: currentAiConfiguration,
    embeddingIdentity, clusterVersionChanged, storedClusterVersion, existingClusterCountBeforeRebuild, storedStoryRelationships };
}
