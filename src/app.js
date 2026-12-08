import path from 'node:path';
import { createArticleTracer, setBackgroundArticleTracer } from './diagnostics/article-trace.js';
import { startArticleStateSnapshot } from './diagnostics/article-state.js';
import * as summaryEngine from '../summary-engine.js';
import { registerFilterLogRoutes } from './smart/prefilter/log-routes.js';
import { articleSourceCooldown, sourceCooldown } from './articles/source-cooldown.js';
import { acquireOpenCliBrowserOriginLease, releaseOpenCliBrowserOriginLease, openOpenCliVerificationTab, startVozWarmTab, getArticleBrowserState } from './opencli-reader.js';
import { createOpenCliVerificationWorkspaces } from './browser/opencli-verification-tab.js';
import { authMiddleware } from './middleware/auth.js';
import { DEFAULT_SESSION_DATA_DIR, loadSessionAuth } from './auth/session.js';
import { createRemoteViewTickets } from './remote-view/tickets.js';
import { createX11VncBridge } from './remote-view/bridge.js';
import { createRemoteViewUpgrade } from './remote-view/upgrade.js';
import { registerRemoteViewRoutes } from './routes/remote-view-routes.js';
import { createScreensaverKeepalive } from './remote-view/screensaver.js';
import { createRemoteVerificationSessions } from './remote-view/verification-sessions.js';
import { createX11Window } from './browser/x11-window.js';
import { createPdfService } from './exports/pdf-service.js';
import { registerPdfRoutes } from './routes/pdf-routes.js';
import { isVozThreadUrl } from './voz-thread-state.js';
import { canonicalIdentity, extractLegacyPosts } from './board/thread-model.js';
import { createBoardCache } from './board/cache-service.js';
import { registerBoardCacheRoutes } from './routes/board-cache-routes.js';
import { isMainThread } from 'node:worker_threads';
import { createSmartNewsEngine } from '../smart-news.js';
import { fastParseRSS } from '../feed-parsers.js';
import { loadConfiguration } from './config.js';
import { installProcessHandlers } from './process-lifecycle.js';
import { createHttpApp } from './http.js';
import { createDatabaseStore } from './database/store.js';
import { captureOperationalLogs } from './observability/logs.js';
import { createParserWorker } from './feeds/parser-worker.js';
import { createArticleProgress } from './articles/progress.js';
import { createArticleCache } from './articles/cache.js';
import { createAiSettings } from './ai/settings.js';
import { createGoogleNewsResolver } from './articles/google-news.js';
import { createArticleFetchPolicy } from './articles/fetch-policy.js';
import { createArticleReaders } from './articles/readers.js';
import { createArticleImages } from './articles/images.js';
import { createArticleParser } from './articles/parser.js';
import { createArticlePipeline } from './articles/pipeline.js';
import {articleFallbackAcquisition} from './articles/fallback-request.js';
import { createArticlePresentation } from './articles/presentation.js';
import { createStoriesRanking } from './ranking/story-ranking-service.js';
import { getSharedVectorStore } from './ranking/vector-store.js';
import { createArticleArchives } from './articles/archives.js';
import { createArticlePrefetch } from './feeds/prefetch.js';
import { createFeedSync } from './feeds/sync.js';
import { createBackgroundStartup } from './jobs/startup.js';
import { registerDiagnosticRoutes } from './routes/diagnostic-routes.js';
import { registerContentFilterRoutes } from './routes/content-filter-routes.js';
import { registerSmartRoutes } from './routes/smart-routes.js';
import { registerDataRoutes } from './routes/data-routes.js';
import { registerFeedRoutes } from './routes/feed-routes.js';
import { registerAiRoutes } from './routes/ai-routes.js';
import { registerArticleRoutes } from './routes/article-routes.js';
import { registerSettingsRoutes } from './routes/settings-routes.js';
import { registerSummaryRoutes } from './routes/summary-routes.js';
import { registerMediaRoutes } from './routes/media-routes.js';
import { registerPageRoutes } from './routes/page-routes.js';
import { registerEventRoutes } from './events.js';
import { startServiceWatchdog } from './observability/memory-budget.js';
import { getGeminiWebResourceState } from './ai/gemini-web.js';
import { getPostSanitizerState } from './articles/post-markup-sanitizer.js';
import { startResourceMonitor } from './observability/resource-monitor.js';
import { getArticleFetchQueueState, getArticleOriginQueues, withArticleFetchLane } from './articles/fetch-lanes.js';
import { getBrowserFetchBudget } from './browser/work-budget.js';
import { getOpenCliResourceState } from './opencli-reader.js';
import { getGlobalAiSchedulerState } from './ai/global-ai-scheduler.js';
import { getLocalComputeState } from './ai/local-compute.js';
import { isSmartRefreshActive } from './smart/refresh/coordination.js';

// Construct one owner per subsystem. Deferred callbacks below connect the
// Smart engine and feed ingestion without module cycles or duplicate state.
export async function createApplication({ isMainModule = false, warmFeedViews = isMainModule, databaseStore, sessionDataDir = DEFAULT_SESSION_DATA_DIR, openVerificationTab } = {}) {
    const config = loadConfiguration();

    const lifecycle = installProcessHandlers();
    if (isMainModule) startServiceWatchdog();

    const http = createHttpApp();
    const diagnosticsDirectory = path.join(sessionDataDir, 'diagnostics');
    const articleTracer = isMainModule ? createArticleTracer(diagnosticsDirectory) : undefined;

    const database = databaseStore || createDatabaseStore();
    const storiesRanking = createStoriesRanking({
        db: database.env.RSS_DATA, vectors: getSharedVectorStore(), background: isMainModule
    });
    await database.initializeWriterLock(!process.env.SKIP_DB_LOCK && isMainThread && isMainModule);
    // Sweep interrupted ranking writes only after taking the database writer lock.
    const storiesReaderReady = isMainModule && Promise.resolve().then(() => storiesRanking.prepareReader())
        .catch(error => console.warn('[STORIES RANKING]', error.message));

    const password = database.env.ADMIN_PASSWORD;
    const legacyMode = process.env.RSS_AUTH_LEGACY_COOKIE;
    if (!password) console.warn('[AUTH] ADMIN_PASSWORD is unset. Sign-in is disabled.');
    else if (legacyMode === 'allow') console.warn('[AUTH] Legacy cookie authentication is enabled. The auth=true cookie can be forged.');
    const auth = await loadSessionAuth({
        dataDir: sessionDataDir,
        secret: process.env.RSS_SESSION_SECRET,
        password,
        legacyMode
    });
    http.app.locals.sessionAuth = auth;
    await sourceCooldown.initialize(database.env.RSS_DATA, { lazy: true });

    if (articleTracer) setBackgroundArticleTracer(articleTracer);
    const logs = captureOperationalLogs();

    const worker = createParserWorker();

    const progress = createArticleProgress();
    const enabled = process.env.RSS_REMOTE_VIEW !== '0';
    const allowedOrigins = process.env.RSS_ALLOWED_ORIGINS;
    const tickets = createRemoteViewTickets();
    const bridge = createX11VncBridge();
    const workspaces = createOpenCliVerificationWorkspaces(sessionDataDir);
    const workspaceCleanup = isMainModule ? workspaces.cleanup() : null;
    const verification = createRemoteVerificationSessions({
        async openTab(target, requestId, signal) {
            await workspaceCleanup;
            if (signal.aborted) return null;
            return openVerificationTab
                ? openVerificationTab(target, requestId, signal)
                : openOpenCliVerificationTab(target, requestId, signal, workspaces);
        },
        progress, cooldown: articleSourceCooldown,
        x11: createX11Window(), screensaver: createScreensaverKeepalive()
    });
    const remoteViewUpgrade = createRemoteViewUpgrade({
        auth, tickets, bridge, enabled, allowedOrigins,
        trustProxy: http.app.get('trust proxy fn'), verification
    });
    registerRemoteViewRoutes({
        app: http.app, progress, tickets, bridge, enabled, allowedOrigins, verification
    });

    const cache = createArticleCache({
        env: database.env,
        _writeJsonAtomic: database._writeJsonAtomic
    });

    const ai = createAiSettings({
        execFileAsync: config.execFileAsync
    });

    const googleNews = createGoogleNewsResolver({
        env: database.env,
        BROWSER_HEADERS: config.BROWSER_HEADERS,
        execFileAsync: config.execFileAsync,
        getLastKnownCachedArticle: cache.getLastKnownCachedArticle
    });

    const smartNews = createSmartNewsEngine({
        db: database.env.RSS_DATA,
        helpers: {
            fastParseRSS,
            waitForHttpIdle: http.waitForHttpIdle,
            prefetchOpenCliOnlyArticles: (...args) => prefetch.prefetchOpenCliOnlyArticles(...args),
            resolveSmartArticleDestinations: googleNews.resolveSmartArticleDestinations,
            observeCacheArticles: (...args) => boardCache.observe(...args)
        },
        headers: config.BROWSER_HEADERS
    });

    const policy = createArticleFetchPolicy({
        env: database.env,
        VIETSERVER_PROXY_BASE: config.VIETSERVER_PROXY_BASE,
        smartNews
    });

    const readers = createArticleReaders({
        resolveArticleSourceUrl: googleNews.resolveArticleSourceUrl,
        VIETSERVER_PROXY_BASE: config.VIETSERVER_PROXY_BASE,
        articleReaderSessions: progress.articleReaderSessions,
        updateArticleFetchProgress: progress.updateArticleFetchProgress,
        JINA_READER_BASE: config.JINA_READER_BASE,
        BROWSER_HEADERS: config.BROWSER_HEADERS,
        CF_PROXY_BASE: config.CF_PROXY_BASE
    });


    const parser = createArticleParser({
        runParserWorker: worker.runParserWorker,
        resolveArticleSourceUrl: googleNews.resolveArticleSourceUrl,
        updateArticleFetchProgress: progress.updateArticleFetchProgress,
        fetchViaJina: readers.fetchViaJina,
        recordArticleFetchOutcome: policy.recordArticleFetchOutcome,
        finishArticleFetchProgress: progress.finishArticleFetchProgress,
        cacheArticleResult: cache.cacheArticleResult,
        fetchViaOpenCli: readers.fetchViaOpenCli
    });

    const pipeline = createArticlePipeline({
        resolveArticleSourceUrl: googleNews.resolveArticleSourceUrl,
        fetchViaJina: readers.fetchViaJina,
        fetchViaOpenCli: readers.fetchViaOpenCli,
        fetchArticleHtmlByStrategy: readers.fetchArticleHtmlByStrategy,
        parseArticleHtmlContent: parser.parseArticleHtmlContent,
        getArticleFetchPolicy: policy.getArticleFetchPolicy
    });

    const images = createArticleImages({
        getLastKnownCachedArticle: cache.getLastKnownCachedArticle,
        getLastKnownCachedArticleImage: cache.getLastKnownCachedArticleImage,
        getArticleFetchPolicy: policy.getArticleFetchPolicy,
        fetchParsedArticleByStrategy: pipeline.fetchParsedArticleByStrategy,
        cacheArticleResult: cache.cacheArticleResult
    });

    const boardCache = createBoardCache({
        env: database.env,
        writeJson: database._writeJsonAtomic,
        loadLegacy: async url => {
            const snapshots = [];
            const id = canonicalIdentity(url);
            await cache._initArticleCacheIndex();
            for (const meta of cache._articleCacheIndex.values()) {
                if (!meta.url) continue;
                try { if (canonicalIdentity(meta.url) !== id) continue; } catch { continue; }
                const old = await cache.getLastKnownCachedArticle(meta.url);
                if (!old?.content) continue;
                const posts = extractLegacyPosts(old.content, meta.url);
                if (!id.includes(':thread:')) posts.push({ thread_id: id, post_id: 'article', author_id: null, author_name: old.author || '', current_content: old.content,
                    created_at: old.pubDate || null, edited_at: null, current_page: 1, current_position: 1, current_visible_number: null, permalink: url });
                snapshots.push({ posts, content: old.content, title: old.title, url: meta.url, captured_at: new Date(meta.cachedAt || Date.now()).toISOString() });
            }
            return snapshots.sort((a, b) => a.captured_at.localeCompare(b.captured_at));
        },
        fetchPage: articleFallbackAcquisition(async (url, feedUrl) => {
            const fetchPolicy = await policy.getArticleFetchPolicy(url, feedUrl);
            let error;
            for (const strategy of fetchPolicy.strategyOrder) {
                try {
                    const result = await withArticleFetchLane('p3', () => pipeline.fetchParsedArticleByStrategy(strategy, url, fetchPolicy, feedUrl));
                    if (result?.isDeletedSource || result?.isDeletedThread || result?.sourceDeleted) return result;
                    if (!result?.content) throw new Error('Source unavailable');
                    if (/\/(?:t|threads)\//.test(new URL(url).pathname) && !result.threadSnapshot?.complete) throw new Error('Reader did not return permanent post IDs');
                    return result;
                } catch (e) { error = e; }
            }
            throw error || new Error('No reader is available');
        })
    });
    registerBoardCacheRoutes({ app: http.app, boardCache, articleTracer });

    registerEventRoutes({
        app: http.app
    });

    // OPENCLI_VOZ_LEASE_ROUTE_V1
    //
    // Fixed-origin endpoint: the browser cannot ask the server to pin
    // arbitrary publishers. It only controls the existing shared voz.vn
    // opencli-fetch context.
    http.app.post(
        '/api/opencli/voz-lease',
        authMiddleware,
        async (req, res) => {
            try {
                const viewerId =
                    String(
                        req.body?.viewerId ||
                        ''
                    ).trim();

                if (
                    !viewerId ||
                    viewerId.length > 160
                ) {
                    return res
                        .status(400)
                        .json({
                            error:
                                'Invalid viewerId'
                        });
                }

                if (
                    req.body?.active ===
                        false
                ) {
                    const result =
                        releaseOpenCliBrowserOriginLease(
                            'https://voz.vn/',
                            viewerId
                        );

                    return res.json({
                        success: true,
                        ...result
                    });
                }

                const result =
                    await acquireOpenCliBrowserOriginLease(
                        'https://voz.vn/',
                        viewerId
                    );

                return res.json({
                    success: true,
                    ...result
                });
            }
            catch (error) {
                console.warn(
                    '[OPENCLI LEASE] VOZ lease request failed:',
                    error.message
                );

                return res
                    .status(500)
                    .json({
                        error:
                            error.message
                    });
            }
        }
    );


    const presentation = createArticlePresentation({
        resolveGoogleNewsUrl: googleNews.resolveGoogleNewsUrl,
        prefetchGoogleNewsCache: googleNews.prefetchGoogleNewsCache,
        getLastKnownCachedArticle: cache.getLastKnownCachedArticle,
        getLastKnownCachedArticleImage: cache.getLastKnownCachedArticleImage,
        getCachedThreadCreationTime: cache.getCachedThreadCreationTime,
        prefetchCardMetadata: cache.prefetchCardMetadata,
        env: database.env, storiesRanking
    });

    const archives = createArticleArchives({
        getCachedArticle: cache.getCachedArticle,
        getCachedArticleMetadata: cache.getCachedArticleMetadata,
        getArticleFetchPolicy: policy.getArticleFetchPolicy,
        fetchParsedArticleByStrategy: pipeline.fetchParsedArticleByStrategy,
        cacheArticleResult: cache.cacheArticleResult,
        _initArticleCacheIndex: cache._initArticleCacheIndex,
        getLastKnownCachedArticle: cache.getLastKnownCachedArticle,
        markUnavailableSourceUrl: presentation.markUnavailableSourceUrl,
        cache
    });

    archives.setBoardCache(boardCache);

    const pdf = createPdfService({
        db: database.env.RSS_DATA,
        retention: cache.getArticleRetention,
        fetchPage: articleFallbackAcquisition(async (url, feedUrl, { page, force }) => {
            const archived = force ? null : await boardCache.articlePage(url);
            if (archived?.content && (!archived.pagination || Number(archived.pagination.currentPage) === page)) return archived;
            const fetchPolicy = await policy.getArticleFetchPolicy(url, feedUrl);
            const cached = force ? null : await cache.getCachedArticle(url);
            if (cached?.content && (!fetchPolicy.hasStrictConfiguredMethods || fetchPolicy.availableStrategies.includes(cached.fetchStrategy))
                && !await archives.shouldRevalidateUnderfilledVozPage(url, cached)) return cached;
            if (await archives.isProtectedDeletedSourceSnapshot(url)) {
                const last = await cache.getLastKnownCachedArticle(url);
                if (last?.content && last.sourceDeletedHasCache !== false) return last;
                throw new Error('The source was deleted and this page was not archived.');
            }
            // PDF work yields before each publisher request so interactive reads keep priority.
            while (progress.activeForegroundRequests > 0) await new Promise(resolve => setTimeout(resolve, 300));
            let error;
            for (const strategy of fetchPolicy.strategyOrder) {
                try {
                    const result = await withArticleFetchLane('p3', () => pipeline.fetchParsedArticleByStrategy(strategy, url, fetchPolicy, feedUrl));
                    if (!result?.content || result.isDeletedSource || result.isDeletedThread) throw new Error('The source page is unavailable.');
                    if (isVozThreadUrl(url) && result.pagination?.nextUrl && (result.content.match(/class=["']voz-post["']/g) || []).length < 20) throw new Error('The source returned an incomplete thread page.');
                    await cache.cacheArticleResult(url, result);
                    return result;
                } catch (e) { error = e; }
            }
            throw error || new Error('No reader is available for this source.');
        })
    });
    registerPdfRoutes({ app: http.app, pdf });


    const prefetch = createArticlePrefetch({
        getBestImage: images.getBestImage,
        BROWSER_HEADERS: config.BROWSER_HEADERS,
        getCachedArticle: cache.getCachedArticle,
        getCachedArticleMetadata: cache.getCachedArticleMetadata,
        getArticleFetchPolicy: policy.getArticleFetchPolicy,
        hasOnlyOpenCliFetchMethod: pipeline.hasOnlyOpenCliFetchMethod,
        fetchParsedArticleByStrategy: pipeline.fetchParsedArticleByStrategy,
        cacheArticleResult: cache.cacheArticleResult,
        env: database.env,
        requiresIndependentDeletionConfirmation: archives.requiresIndependentDeletionConfirmation,
        buildDeletedSourceResponse: archives.buildDeletedSourceResponse,
        waitForHttpIdle: http.waitForHttpIdle,
        progress,
        googleNews
    });

    const sync = createFeedSync({
        observeCacheArticles: boardCache.observe,
        CF_PROXY_BASE: config.CF_PROXY_BASE,
        BROWSER_HEADERS: config.BROWSER_HEADERS,
        VIETSERVER_PROXY_BASE: config.VIETSERVER_PROXY_BASE,
        fetchViaVietserver: (...args) => withArticleFetchLane('p3', () => readers.fetchViaVietserver(...args)),
        execFileAsync: config.execFileAsync,
        recordFetch: logs.recordFetch,
        fetchWithCookies: (...args) => withArticleFetchLane('p3', () => readers.fetchWithCookies(...args)),
        runParserWorker: worker.runParserWorker,
        googleDecoder: googleNews.googleDecoder,
        resolveGoogleNewsUrl: googleNews.resolveGoogleNewsUrl,
        prefetchGoogleNewsCache: googleNews.prefetchGoogleNewsCache,
        fetchPdfCreationDate: (...args) => sourceCooldown.run(args[0], () => images.fetchPdfCreationDate(...args)),
        hasOnlyOpenCliFetchMethod: pipeline.hasOnlyOpenCliFetchMethod,
        scheduleEagerArticleImage: images.scheduleEagerArticleImage,
        getBestImage: images.getBestImage,
        prefetchOpenCliOnlyArticles: prefetch.prefetchOpenCliOnlyArticles,
        computeUniversalPrefetchList: prefetch.computeUniversalPrefetchList,
        reconcileAllConfiguredSourceFetchMethods: policy.reconcileAllConfiguredSourceFetchMethods,
        waitForHttpIdle: http.waitForHttpIdle,
        env: database.env,
        runUniversalTabPrefetch: prefetch.runUniversalTabPrefetch,
        gcAndLogMemory: http.gcAndLogMemory
    });

    const startup = createBackgroundStartup({
        boardCache,
        reconcileAllConfiguredSourceFetchMethods: policy.reconcileAllConfiguredSourceFetchMethods,
        cleanupArticleCache: async () => {
            await boardCache.cleanup();
            await pdf.initialize();
            await pdf.cleanup();
            await cache.cleanupArticleCache();
        },
        env: database.env,
        startSequentialSyncLoop: sync.startSequentialSyncLoop,
        gcAndLogMemory: http.gcAndLogMemory,
        smartNews,
        waitForHttpIdle: http.waitForHttpIdle,
        prefetchOpenCliOnlyArticles: prefetch.prefetchOpenCliOnlyArticles,
        resolveSmartArticleDestinations: googleNews.resolveSmartArticleDestinations,
        BROWSER_HEADERS: config.BROWSER_HEADERS,
        runUniversalTabPrefetch: prefetch.runUniversalTabPrefetch,
        deletedVozThreads: archives.deletedVozThreads,
        getCachedArticle: cache.getCachedArticle,
        enqueueVozCacheBoardCrawl: archives.enqueueVozCacheBoardCrawl,
        triggerVozCurrentPageBackgroundUpdate: archives.triggerVozCurrentPageBackgroundUpdate,
        VOZ_CACHE_BOARD_REFRESH_INTERVAL_MS: archives.VOZ_CACHE_BOARD_REFRESH_INTERVAL_MS,
        http
    });

    const resourceMonitor = isMainModule ? startResourceMonitor({ monitorLoopGaps: true, collect: () => ({
        articleQueues: getArticleFetchQueueState(), browserBudget: getBrowserFetchBudget(),
        browser: { ...getOpenCliResourceState(), gemini: getGeminiWebResourceState() }, ai: getGlobalAiSchedulerState(),
        localCompute: getLocalComputeState(), smartRunning: isSmartRefreshActive(),
        parsedCache: database.getResourceState(), postMarkupCache: getPostSanitizerState(), activeArticleRequests: progress.activeForegroundRequests,
        syncPaused: sync.syncPaused, lastSyncCompletedAt: sync.lastSyncCompletedAt,
    }) }) : null;
    registerDiagnosticRoutes({
        app: http.app,
        processStartTime: lifecycle.processStartTime,
        fetchHistory: logs.fetchHistory,
        auth,
        allowedOrigins,
        manualSyncProgress: sync.manualSyncProgress,
        pruneOldEntries: logs.pruneOldEntries,
        systemLogs: logs.systemLogs,
        sync,
        resourceMonitor
    });

    registerContentFilterRoutes({
        app: http.app,
        env: database.env
    });

    registerFilterLogRoutes({ app: http.app, db: database.env.RSS_DATA });

    registerSmartRoutes({
        app: http.app,
        reconcileAllConfiguredSourceFetchMethods: policy.reconcileAllConfiguredSourceFetchMethods,
        smartNews,
        synchronizeConfiguredSourceFetchMethods: policy.synchronizeConfiguredSourceFetchMethods,
        setManualSyncProgress: sync.setManualSyncProgress,
        finishManualSyncProgress: sync.finishManualSyncProgress
    });

    const feedViews = registerDataRoutes({
        app: http.app,
        serveSmartData: presentation.serveSmartData,
        env: database.env,
        prepareArticleForClient: presentation.prepareArticleForClient,
        prepareArticlesForClient: presentation.prepareArticlesForClient,
        progress
    });
    registerFeedRoutes({
        app: http.app,
        setManualSyncProgress: sync.setManualSyncProgress,
        syncFeeds: sync.syncFeeds,
        env: database.env,
        smartNews,
        finishManualSyncProgress: sync.finishManualSyncProgress,
        getRootDomain: policy.getRootDomain,
        ARTICLE_FETCH_BASE_POINTS: policy.ARTICLE_FETCH_BASE_POINTS,
        normalizeConfiguredSourceFetchMethods: policy.normalizeConfiguredSourceFetchMethods,
        synchronizeConfiguredSourceFetchMethods: policy.synchronizeConfiguredSourceFetchMethods
    });

    registerAiRoutes({
        app: http.app,
        env: database.env,
        readOnlineAiUsageWindow: ai.readOnlineAiUsageWindow,
        validateGeminiKey: ai.validateGeminiKey,
        persistAndActivateGeminiKey: ai.persistAndActivateGeminiKey
    });

    registerArticleRoutes({
        app: http.app,
        articleTracer,
        getArticleFetchPolicy: policy.getArticleFetchPolicy,
        fetchArticleHtmlByStrategy: readers.fetchArticleHtmlByStrategy,
        articleReaderSessions: progress.articleReaderSessions,
        articleFetchProgress: progress.articleFetchProgress,
        ARTICLE_FETCH_BASE_POINTS: policy.ARTICLE_FETCH_BASE_POINTS,
        resolveGoogleNewsUrl: googleNews.resolveGoogleNewsUrl,
        setArticleFetchPreference: policy.setArticleFetchPreference,
        rankArticleFetchStrategies: policy.rankArticleFetchStrategies,
        isProtectedDeletedSourceSnapshot: archives.isProtectedDeletedSourceSnapshot,
        deleteCachedArticle: cache.deleteCachedArticle,
        ARTICLE_CACHE_DIR: cache.ARTICLE_CACHE_DIR,
        updateArticleFetchProgress: progress.updateArticleFetchProgress,
        getLastKnownCachedArticle: cache.getLastKnownCachedArticle,
        clearUnavailableSourceUrl: presentation.clearUnavailableSourceUrl,
        finishArticleFetchProgress: progress.finishArticleFetchProgress,
        buildDeletedSourceResponse: archives.buildDeletedSourceResponse,
        getCachedArticle: cache.getCachedArticle,
        shouldRevalidateUnderfilledVozPage: archives.shouldRevalidateUnderfilledVozPage,
        getArticleFetchPreferences: policy.getArticleFetchPreferences,
        cacheArticleResult: cache.cacheArticleResult,
        deletedVozThreads: archives.deletedVozThreads,
        DELETED_SOURCE_TOMBSTONE: archives.DELETED_SOURCE_TOMBSTONE,
        triggerVozNextPagePrefetch: archives.triggerVozNextPagePrefetch,
        triggerVozCurrentPageBackgroundUpdate: archives.triggerVozCurrentPageBackgroundUpdate,
        triggerNextFiveArticlesPrefetch: prefetch.triggerNextFiveArticlesPrefetch,
        recordArticleFetchOutcome: policy.recordArticleFetchOutcome,
        requiresIndependentDeletionConfirmation: archives.requiresIndependentDeletionConfirmation,
        fetchViaJina: readers.fetchViaJina,
        expandArticleResultForSource: pipeline.expandArticleResultForSource,
        fetchViaOpenCli: readers.fetchViaOpenCli,
        parseArticleHtmlContent: parser.parseArticleHtmlContent,
        cache,
        progress
    });

    registerSettingsRoutes({
        boardCache,
        app: http.app,
        env: database.env
    });

    registerSummaryRoutes({
        app: http.app,
        summaryEngine,
        decodeGoogleNews: googleNews.decodeGoogleNews,
        BROWSER_HEADERS: config.BROWSER_HEADERS,
        fetchViaVietserver: readers.fetchViaVietserver,
        env: database.env
    });

    registerMediaRoutes({
        app: http.app,
        CF_PROXY_BASE: config.CF_PROXY_BASE,
        BROWSER_HEADERS: config.BROWSER_HEADERS,
        getBestImage: images.getBestImage,
        getLastKnownCachedArticleImage: cache.getLastKnownCachedArticleImage
    });

    registerPageRoutes({
        app: http.app
    });

    await storiesReaderReady;
    if (isMainModule) await storiesRanking.warmDefaultView()
        .catch(error => console.warn('[STORIES RANKING]', error.message));
    if (warmFeedViews) {
        let timer;
        const deadline = new Promise(resolve => { timer = setTimeout(resolve, 15_000); });
        try {
            await Promise.race([
                feedViews.warm().catch(error => console.warn('[FEED SNAPSHOT]', error.message)),
                deadline
            ]);
        } finally { clearTimeout(timer); }
    }
    return {
        app: http.app,
        port: config.PORT,
        listenHost: config.LISTEN_HOST,
        remoteViewUpgrade,
        async closeRemoteViews(reason, options) {
            await Promise.all([verification.closeAll(reason), bridge.closeAll(reason, options)]);
        },
        startBackgroundServices: async () => {
            presentation.startStoriesRanking();
            startVozWarmTab();
            if (articleTracer) startArticleStateSnapshot(diagnosticsDirectory, async () => ({
                queues: getArticleOriginQueues(),
                foreground: getArticleFetchQueueState().foreground,
                browserBudget: getBrowserFetchBudget(),
                browser: getArticleBrowserState(),
                cooldowns: await articleSourceCooldown.snapshot()
            }));
            await boardCache.initialize();
            startup.startBackgroundServices();
            void boardCache.tick().catch(error => console.warn('[CACHE STARTUP]', error.message));
        },
        database, cache, worker, policy, readers, parser, pipeline, archives, pdf,
        prefetch, sync, smartNews, progress, googleNews, presentation
    };
}
