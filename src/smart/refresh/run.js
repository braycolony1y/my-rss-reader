import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { canonicalSmartCategory } from '../../utils/smart-destinations.js';
import { clusterSmartCandidates } from '../clustering/execute.js';
import { VALID_SMART_CATEGORIES } from '../config.js';
import { toVietnamIso } from '../dates/publication-time.js';
import { pruneEmbeddingCache, disposeEmbeddingModel } from '../embeddings/index.js';
import { publishSmartSnapshot } from '../persistence/publication.js';
import { prepareSmartCandidates } from './candidates.js';
import { beginSmartRefresh, endSmartRefresh } from './coordination.js';
import { createSmartRefreshMetrics, recordSmartRefreshMetrics } from './metrics.js';
import { resolveSmartCandidates } from './resolve-publication.js';
import { coalesceSmartRefresh } from './coalescing.js';

export function createSmartRefresh({ db, helpers, headers, getSources, getSourceSettings, getSettings, setStatus, clusterWorkerFactory }) {
  let running = false;
  let currentProgress = {
    active: false,
    stage: 'idle',
    message:
      'Waiting for the next Smart refresh.',
    current: 0,
    total: 0,
    percent: 0,
    updatedAt:
      toVietnamIso(Date.now())
  };

  async function sync(
    onProgress = null,
    targetCategory = null,
    options = {}
  ) {
    targetCategory = targetCategory ? canonicalSmartCategory(targetCategory) : null;
    if (running) {
      return {
        ok: true,
        skipped: true,
        reason:
          'Smart refresh already running'
      };
    }

    running = true;
    const storiesBuilderStopped = beginSmartRefresh();
    let refreshLeaseActive = true;

    const startedAt =
      toVietnamIso(Date.now());

    const isTargeted =
      targetCategory &&
      VALID_SMART_CATEGORIES.has(
        targetCategory
      );

    const notify =
      (
        stage,
        message,
        extra = {}
      ) => {
        const terminal =
          stage ===
          'smart-ready' ||
          stage ===
          'smart-error';

        const progressExtra = {
          ...extra
        };
        if (currentProgress.stage !== stage) {
          for (const key of [
            'current', 'total', 'remaining', 'percent',
            'reviewGroupId', 'reviewArticleCount', 'reviewResolution'
          ]) {
            if (!(key in progressExtra)) progressExtra[key] = undefined;
          }
        }
        const current = Number(progressExtra.current);
        const total = Number(progressExtra.total);
        if (
          Number.isFinite(current) &&
          Number.isFinite(total) &&
          total >= 0
        ) {
          progressExtra.remaining = Math.max(
            0,
            total - current
          );
          if (!Number.isFinite(Number(progressExtra.percent))) {
            progressExtra.percent = total > 0
              ? Math.round(current / total * 100)
              : 100;
          }
        }

        currentProgress = {
          ...currentProgress,
          stage,
          message,
          active: !terminal,
          updatedAt:
            toVietnamIso(
              Date.now()
            ),
          ...progressExtra
        };

        if (
          stage ===
          'smart-ready'
        ) {
          currentProgress.percent =
            100;
        }

        if (
          typeof onProgress ===
          'function'
        ) {
          onProgress(
            currentProgress
          );
        }
      };

    let smartSources = [];
    const metrics = createSmartRefreshMetrics();
    let attemptedState = null;
    const phases = {};
    const eventLoopDelay = monitorEventLoopDelay({ resolution: 10 });
    eventLoopDelay.enable();

    try {
      await storiesBuilderStopped;
      const configuredSources = await getSourceSettings();
      smartSources = await getSources(configuredSources);

      let phaseStart = performance.now();
      let prepared = await prepareSmartCandidates({
        db, smartSources, configuredSources, getSettings, setStatus,
        getProgress: () => currentProgress, notify, metrics, options,
        isTargeted, targetCategory, startedAt, helpers, headers,
        setAttemptedState: value => { attemptedState = value; }
      });
      phases.prepare = performance.now() - phaseStart;
      if (prepared.outcome) return prepared.outcome;
      let { candidates, existingClusters, storyIdRetentionClusters, ...configuration } = prepared;
      prepared = null;
      await new Promise(resolve => setImmediate(resolve));
      phaseStart = performance.now();
      let clustered = await clusterSmartCandidates({
        ...configuration, candidates, existingClusters, clusterWorkerFactory,
        metrics, notify, options
      });
      phases.cluster = performance.now() - phaseStart;
      await new Promise(resolve => setImmediate(resolve));
      phaseStart = performance.now();
      let publicationPromise = resolveSmartCandidates({
        ...configuration, ...clustered, candidates, existingClusters,
        storyIdRetentionClusters, isTargeted, targetCategory, startedAt,
        db, notify, metrics
      });
      // The resolve stage owns the input graphs now.
      candidates = null;
      existingClusters = null;
      storyIdRetentionClusters = null;
      clustered = null;
      let publication = await publicationPromise;
      publicationPromise = null;
      phases.resolve = performance.now() - phaseStart;
      await new Promise(resolve => setImmediate(resolve));
      phaseStart = performance.now();
      let completionPromise = publishSmartSnapshot({
        ...configuration, ...publication, smartSources, db, notify,
        metrics, startedAt,
        getProgress: () => currentProgress
      });
      publication = null;
      const completed = await completionPromise;
      completionPromise = null;
      phases.publish = performance.now() - phaseStart;

      await setStatus(
        completed
      );

      notify(
        'smart-ready',
        `Smart feed ready: ${completed.clusterCount} clusters.`
      );

      console.log(
        '[SMART] Ready:',
        completed.clusterCount,
        'clusters from',
        completed.candidateCount,
        'candidates'
      );

      return {
        ok: true,
        ...completed
      };
    } catch (error) {
      if (error.code === 'CLUSTER_VERIFICATION_UNRESOLVED' && attemptedState) await db.put('smartClusteringFailedAttempt', JSON.stringify({ ...attemptedState, unresolvedAmbiguousGroups: metrics.unresolvedAmbiguousGroups }));
      notify(
        'smart-error',
        'Smart refresh failed.',
        {
          failed: true,
          error:
            error.message
        }
      );

      const failed = {
        metrics,
        state: 'error',
        startedAt,
        completedAt:
          toVietnamIso(
            Date.now()
          ),
        error:
          error.message,
        configuredSourceCount:
          smartSources.length,
        progress:
          currentProgress
      };

      await setStatus(failed);

      console.error(
        '[SMART] Refresh failed:',
        error.message
      );

      return {
        ok: false,
        ...failed
      };
    } finally {
      await recordSmartRefreshMetrics(db, metrics);
      eventLoopDelay.disable();
      const ms = duration => duration == null ? 'n/a' : `${duration.toFixed(1)}ms`;
      const maxDelay = eventLoopDelay.count ? eventLoopDelay.max / 1e6 : null;
      console.log(`[SMART PHASES] prepare=${ms(phases.prepare)} cluster=${ms(phases.cluster)} resolve=${ms(phases.resolve)} publish=${ms(phases.publish)} maxEventLoopDelay=${ms(maxDelay)}`);
      if (refreshLeaseActive) {
        endSmartRefresh();
        refreshLeaseActive = false;
      }
      running = false;

      pruneEmbeddingCache();

      const idleMs = Number(process.env.SMART_EMBEDDING_WORKER_IDLE_MS) || 0;
      if (idleMs > 0) {
        setTimeout(() => {
          if (!running) {
            disposeEmbeddingModel();
          }
        }, idleMs);
      }

      if (process.env.SMART_FORCE_GC === '1' && typeof global.gc === 'function') {
        global.gc();
      }
    }
  }

  return { sync: coalesceSmartRefresh(sync), getProgress: () => currentProgress, isRunning: () => running };
}
