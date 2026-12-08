import { selectUniversalPrefetchTargets } from './prefetch-targets.js';
import { createPublicationUrlMemo, reconcileFeedPublication } from './publication.js';
import { serializeFeedPublication } from './publication-order.js';
import { measureLoopStage } from '../observability/loop-gap.js';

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
        const normalizeUrl = createPublicationUrlMemo();
        const refreshed = applyHistory
            ? measureLoopStage('rss.writer.history', () => applyHistory(selected.articles, current.articles || [], normalizeUrl))
            : selected.articles;
        publication = reconcileFeedPublication(current, refreshed, selected.feeds, normalizeUrl);
        if (includePrefetch) {
            try {
                const targets = measureLoopStage('rss.prefetch-selection', () => selectUniversalPrefetchTargets(
                    publication.articles, current.smartClusters || [], current.blockedArticleKeywords || []));
                publication.changes.universalPrefetchTargets = measureLoopStage('rss.stringify', () => JSON.stringify(targets));
            } catch (error) { console.error('[PREFETCH ENGINE] Target computation failed:', error.message); }
        }
        return publication.changes;
    }, {
        loopStage: 'rss.writer',
        readKeys: FEED_PUBLICATION_KEYS.filter(key => key !== 'universalPrefetchTargets'
            && (includePrefetch || key !== 'blockedArticleKeywords')),
        readProjections: { smartClusters: 'links', smartRawArticles: 'links' }
    });
    order?.commit(admitted);
    return publication.articles;
}
