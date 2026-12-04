import sourceRegistry from '../sources/index.js';
import { authMiddleware } from '../middleware/auth.js';
import { publisherIcon } from '../utils/article-utils.js';
import { sourceFetchPolicyIdentity } from '../../smart-news.js';
import { storedSmartSources } from '../smart/sources/settings.js';
import {manualRefreshOptions} from '../articles/manual-refresh-scopes.js';
import {manualSyncOutcome} from '../feeds/manual-sync-outcome.js';

export function registerFeedRoutes({
    app,
    setManualSyncProgress,
    syncFeeds,
    env,
    smartNews,
    finishManualSyncProgress,
    getRootDomain,
    ARTICLE_FETCH_BASE_POINTS,
    normalizeConfiguredSourceFetchMethods,
    synchronizeConfiguredSourceFetchMethods,
} = {}) {
    app.post('/api/sync', authMiddleware, async (req, res) => {
        let targetFeedUrl = req.body && req.body.feedUrl ? req.body.feedUrl : null;
        let targetCategory = req.body && req.body.category ? req.body.category : null;
        const requestId = String(req.body?.requestId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
        setManualSyncProgress(requestId, 'starting', targetFeedUrl ? 'Preparing this source…' : targetCategory ? `Preparing ${targetCategory} refresh…` : 'Preparing feed refresh…');
        try {
            const result = await syncFeeds(env, targetFeedUrl, progress => {
                setManualSyncProgress(requestId, progress.stage, progress.message, progress);
            }, targetCategory, manualRefreshOptions(targetFeedUrl, targetCategory));
            if (!targetFeedUrl && !targetCategory) {
                setManualSyncProgress(requestId, 'smart', 'Updating Smart clusters…');
                result.smart = await smartNews.sync(progress => {
                    setManualSyncProgress(requestId, progress.stage, progress.message, progress);
                }, null, manualRefreshOptions());
            }
            const outcome = manualSyncOutcome(result);
            finishManualSyncProgress(requestId, outcome.message, {failed: outcome.failed});
            res.json({...result, success: !outcome.failed, message: outcome.message});
        } catch (error) {
            finishManualSyncProgress(requestId, 'Refresh failed.', { failed: true, error: error.message });
            res.status(500).json({ success: false, error: error.message });
        }
    });

    app.post('/api/feeds', authMiddleware, async (req, res) => {
        try {
            let { url: feedUrl, category } = req.body;
            feedUrl = feedUrl.trim();
            if (!feedUrl.startsWith('http')) feedUrl = 'https://' + feedUrl;
            await env.RSS_DATA.updateMany(['feeds', 'smartSources'], ({ feeds, smartSources }) => {
                const current = feeds || [];
                if (current.some(feed => feed.url === feedUrl)) return {};
                let cleanHostname = new URL(feedUrl).hostname;
                if (cleanHostname.includes('dj.com') || cleanHostname.includes('wsj')) cleanHostname = 'wsj.com';
                if (cleanHostname.includes('bbc')) cleanHostname = 'bbc.com';
                const source = sourceRegistry.getHandler(feedUrl);
                const rootDomain = getRootDomain(feedUrl);
                const sameDomain = current.find(feed => getRootDomain(feed.url) === rootDomain && feed.fetchMethods?.length);
                const inherited = sameDomain || (rootDomain && storedSmartSources(smartSources).find(item =>
                    sourceFetchPolicyIdentity(item) === rootDomain && item.fetchMethods.length));
                return { feeds: JSON.stringify([...current, {
                    url: feedUrl,
                    title: source?.feedTitle || cleanHostname,
                    category: category || 'Others',
                    icon: source?.publisherIcon?.(cleanHostname) || publisherIcon(cleanHostname),
                    excludeFromSmart: req.body.excludeFromSmart || false,
                    fetchMethods: [...(inherited?.fetchMethods || [])]
                }]) };
            });
            res.status(200).send('Added');
        } catch (e) {
            res.status(400).send(e.message);
        }
    });

    app.put('/api/feeds', authMiddleware, async (req, res) => {
        const { url: feedUrl, title, category, fetchMethods, excludeFromSmart } = req.body;
        const requestedFetchMethods = Array.isArray(fetchMethods) ? fetchMethods : [];
        const invalidFetchMethods = requestedFetchMethods.filter(method => !(method in ARTICLE_FETCH_BASE_POINTS));
        if (invalidFetchMethods.length) {
            return res.status(400).send(`Unknown fetch method(s): ${[...new Set(invalidFetchMethods)].join(', ')}`);
        }
        const normalizedFetchMethods = normalizeConfiguredSourceFetchMethods(requestedFetchMethods);
        const synchronized = await synchronizeConfiguredSourceFetchMethods(
            feedUrl, normalizedFetchMethods, {
                title, category, ...(excludeFromSmart === undefined ? {} : { excludeFromSmart })
            }
        );
        if (synchronized) {
            res.status(200).json({ ok: true, ...synchronized });
        } else {
            res.status(404).send('Not Found');
        }
    });

    app.delete('/api/feeds', authMiddleware, async (req, res) => {
        const { url: feedUrl } = req.body;
        let finalFeed = false, removedArticles, keptOldArticles = false;
        await env.RSS_DATA.updateMany(['feeds', 'articles'], ({ feeds, articles }) => {
            const currentFeeds = feeds || [];
            const remainingFeeds = currentFeeds.filter(feed => feed.url !== feedUrl);
            if (remainingFeeds.length === currentFeeds.length) return {};
            if (!remainingFeeds.length) {
                finalFeed = true;
                return {};
            }
            const currentArticles = articles || [];
            const remainingArticles = currentArticles.filter(article => article.feedUrl !== feedUrl);
            removedArticles = currentArticles.length - remainingArticles.length;
            keptOldArticles = removedArticles > 0 && remainingArticles.length === 0;
            return {
                feeds: JSON.stringify(remainingFeeds),
                ...(keptOldArticles ? {} : { articles: JSON.stringify(remainingArticles) })
            };
        }, { allowLargeReduction: true });
        if (finalFeed) return res.status(409).send('The final feed cannot be removed because it would leave the database without a source.');
        if (keptOldArticles) {
            console.error('[DB SAFETY] Feed removal would wipe every stored article; old articles were retained until another source syncs.');
        }
        if (removedArticles !== undefined) {
            console.log(`[FEEDS] Deleted feed "${feedUrl}" and removed ${keptOldArticles ? 0 : removedArticles} associated articles.`);
        }
        res.status(200).send('Deleted');
    });

    app.post('/api/feeds/reorder', authMiddleware, async (req, res) => {
        try {
            const { feeds: newFeedsOrder } = req.body;
            if (!Array.isArray(newFeedsOrder)) return res.status(400).send('Invalid data format');
            const incomingUrls = newFeedsOrder.map(feed => feed?.url).filter(Boolean).sort();
            let validOrder;
            await env.RSS_DATA.updateMany(['feeds'], ({ feeds }) => {
                const current = feeds || [];
                const currentUrls = current.map(feed => feed.url).sort();
                validOrder = currentUrls.length === incomingUrls.length && currentUrls.every((url, index) => url === incomingUrls[index]);
                if (!validOrder) return {};
                const feedsByUrl = new Map(current.map(feed => [feed.url, feed]));
                return { feeds: JSON.stringify(newFeedsOrder.map(feed => ({
                    ...feedsByUrl.get(feed.url), category: feed.category
                }))) };
            });
            if (!validOrder) {
                return res.status(400).send('Reorder must contain every existing feed exactly once.');
            }
            res.status(200).send('Reordered');
        } catch (e) {
            res.status(500).send(e.message);
        }
    });

    app.post('/api/categories/reorder', authMiddleware, async (req, res) => {
        try {
            const { categoryOrder } = req.body;
            if (!Array.isArray(categoryOrder)) return res.status(400).send('Invalid format');
            await env.RSS_DATA.put('categoryOrder', JSON.stringify(categoryOrder));
            res.status(200).send('Categories Reordered');
        } catch (e) {
            res.status(500).send(e.message);
        }
    });

}
