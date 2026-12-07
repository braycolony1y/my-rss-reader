import { readMany } from '../database/read-many.js';
import { createClientArticlePreparer } from './client-preparer.js';
import { smartDestination } from '../utils/smart-destinations.js';
import { getSharedVectorStore } from '../ranking/vector-store.js';
import { createStoriesRanking } from '../ranking/story-ranking-service.js';
import { normalizeStateUrl, NormalizedSet } from '../utils/article-utils.js';

export function createArticlePresentation({
    resolveGoogleNewsUrl,
    prefetchGoogleNewsCache,
    prefetchCardMetadata,
    getLastKnownCachedArticle,
    getLastKnownCachedArticleImage = async url => (await getLastKnownCachedArticle(url))?.image,
    getCachedThreadCreationTime,
    env,
    rankingVectors = getSharedVectorStore(),
    storiesRanking = env && createStoriesRanking({ db: env.RSS_DATA, vectors: rankingVectors }),
} = {}) {
    // The non-Stories list route still serves Smart snapshot history.
    let _smartClustersHistory = {};
    const prepareArticleForClient = createClientArticlePreparer({ resolveGoogleNewsUrl, prefetchGoogleNewsCache,
        getLastKnownCachedArticle, getLastKnownCachedArticleImage, prefetchCardMetadata, getCachedThreadCreationTime });
    const prepareArticlesForClient = prepareArticleForClient.prepareList;

    function markUnavailableSourceUrl(url) {
        const normalizedUrl = normalizeStateUrl(url);
        if (!normalizedUrl) return Promise.resolve();
        return env.RSS_DATA.updateMany(['unavailableSourceUrls'], ({ unavailableSourceUrls }) => {
            const urls = unavailableSourceUrls || [];
            const unavailable = new NormalizedSet(urls);
            if (unavailable.has(normalizedUrl)) return {};
            return { unavailableSourceUrls: JSON.stringify([...urls, normalizedUrl]) };
        });
    }

    function clearUnavailableSourceUrl(url) {
        const normalizedUrl = normalizeStateUrl(url);
        if (!normalizedUrl) return Promise.resolve();
        return env.RSS_DATA.updateMany(['unavailableSourceUrls'], ({ unavailableSourceUrls }) => {
            const urls = unavailableSourceUrls || [];
            const nextUrls = urls.filter(value => normalizeStateUrl(value) !== normalizedUrl);
            if (nextUrls.length === urls.length) return {};
            return { unavailableSourceUrls: JSON.stringify(nextUrls) };
        });
    }

    async function serveSmartData(req, res) {
        const started = performance.now();
        const abort = new AbortController();
        const disconnect = () => { if (!res.writableEnded) abort.abort(); };
        res.once?.('close', disconnect);
        const timings = {};
        let phaseAt = started;
        const mark = name => {
            const now = performance.now();
            timings[name] = now - phaseAt;
            phaseAt = now;
        };
        mark('request-received');
        try {
            const lean = req.query.lean === '1';
            const values = await readMany(env.RSS_DATA, [
                'smartClusterVersion', 'readStates', 'savedStates', 'boardStates', 'hiddenStates',
                'blockedArticleKeywords', 'unavailableSourceUrls',
                ...(lean ? [] : ['feeds', 'categoryOrder', 'userPreferences'])
            ], { shared: true });
            if (abort.signal.aborted) return;
            const { feeds, readStates, savedStates, boardStates, hiddenStates, categoryOrder, userPreferences,
                blockedArticleKeywords, unavailableSourceUrls, smartClusterVersion } = values;
            const latestSmartVersion = smartClusterVersion || '';
            storiesRanking.observe(latestSmartVersion);
            mark('persisted-read');

            const result = await storiesRanking.page({
                destination: smartDestination(req.query.filterValue, req.query.smartRegion),
                hideRead: req.query.hideRead === 'true',
                searchQuery: String(req.query.searchQuery || '').toLowerCase(),
                smartView: req.query.smartView,
                requestedVersion: req.query.smartVersion,
                latestVersion: latestSmartVersion,
                requestedPage: Math.max(1, parseInt(req.query.page) || 1),
                limit: Math.max(1, Math.min(100, parseInt(req.query.limit) || 40)),
                readStates: readStates || [], hiddenStates: hiddenStates || [],
                blockedKeywords: blockedArticleKeywords || [], unavailableUrls: unavailableSourceUrls || []
            }, abort.signal);
            if (abort.signal.aborted) return;
            const { articles, cacheHit, ...view } = result;
            mark('ranking-view');
            const paginatedArticles = await prepareArticlesForClient(articles);
            if (abort.signal.aborted) return;
            mark('card-preparation');
            res.setHeader('X-Smart-View-Cache', cacheHit ? 'hit' : 'miss');
            const payload = {
                ...(lean ? {} : { feeds: feeds || [], categoryOrder: categoryOrder || [], userPreferences: userPreferences || {} }),
                readStates: readStates || [], savedStates: savedStates || [], boardStates: boardStates || [], hiddenStates: hiddenStates || [],
                ...view, articles: paginatedArticles,
                smartClusterVersion: view.rankingVersion ?? latestSmartVersion,
                latestSmartVersion
            };
            const serialized = res.send ? JSON.stringify(payload) : null;
            mark('serialization');
            timings['smart-data'] = performance.now() - started;
            res.setHeader('Server-Timing', Object.entries(timings).map(([name, ms]) => `${name};dur=${ms.toFixed(3)}`).join(', '));
            if (process.env.SMART_REFRESH_PROFILE) console.info('[SMART REFRESH]', JSON.stringify(timings));
            return res.send ? res.type('json').send(serialized) : res.json(payload);
        } catch (error) {
            if (!abort.signal.aborted) throw error;
        } finally {
            res.off?.('close', disconnect);
        }
    }

    return {
        startStoriesRanking: () => storiesRanking?.start(),
        refreshStoriesRanking: () => storiesRanking?.refresh(),
        releaseTransientCaches() {
            _smartClustersHistory = {};
            storiesRanking?.clear();
        },
        markUnavailableSourceUrl,
        serveSmartData,
        get _smartClustersHistory() { return _smartClustersHistory; },
        prepareArticleForClient,
        prepareArticlesForClient,
        clearUnavailableSourceUrl
    };
}
