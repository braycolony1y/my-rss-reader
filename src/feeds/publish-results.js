import { selectUniversalPrefetchTargets } from './prefetch-targets.js';
import { reconcileFeedPublication } from './publication.js';
import { serializeFeedPublication } from './publication-order.js';

export const FEED_PUBLICATION_KEYS = ['feeds', 'articles', 'savedStates', 'boardStates',
    'readStates', 'hiddenStates', 'smartClusters', 'smartRawArticles', 'blockedArticleKeywords', 'universalPrefetchTargets'];

export function publishFeedResults(db, articles, feeds, includePrefetch = false, order = null, applyHistory) {
    return serializeFeedPublication(db, () => publishNow(db, articles, feeds, includePrefetch, order, applyHistory));
}

async function publishNow(db, articles, feeds, includePrefetch, order, applyHistory) {
    let publication;
    let admitted = articles;
    await db.updateMany(FEED_PUBLICATION_KEYS, current => {
        const selected = order?.select(articles, feeds) || {articles, feeds};
        admitted = selected.articles;
        const refreshed = applyHistory ? applyHistory(selected.articles, current.articles || []) : selected.articles;
        publication = reconcileFeedPublication(current, refreshed, selected.feeds);
        if (includePrefetch) {
            try {
                publication.changes.universalPrefetchTargets = JSON.stringify(selectUniversalPrefetchTargets(
                    publication.articles, current.smartClusters || [], current.blockedArticleKeywords || []));
            } catch (error) { console.error('[PREFETCH ENGINE] Target computation failed:', error.message); }
        }
        return publication.changes;
    }, {
        readKeys: FEED_PUBLICATION_KEYS.filter(key => key !== 'universalPrefetchTargets'
            && (includePrefetch || key !== 'blockedArticleKeywords')),
        readProjections: { smartClusters: 'links', smartRawArticles: 'links' }
    });
    order?.commit(admitted);
    return publication.articles;
}
