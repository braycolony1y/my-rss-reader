import test from 'node:test';
import assert from 'node:assert/strict';
import {createArticlePrefetch} from '../src/feeds/prefetch.js';
import {getCurrentArticleFetchLaneContext} from '../src/articles/fetch-lanes.js';

test('next-article and idle prefetch actually dispatch allowed strategies in their intended lanes', async () => {
    const article = {link: 'https://example.com/next', title: 'Next article', feedUrl: 'feed'};
    const policy = {strategyOrder: ['direct'], availableStrategies: ['direct']};
    const calls = [];
    let metadataReads = 0;
    let notify;
    const cached = new Promise(resolve => {notify = resolve;});
    let matchVersion;
    const env = {RSS_DATA: {get: async key => key === 'universalPrefetchMatchVersion'
        ? matchVersion : ['articles', 'universalPrefetchTargets'].includes(key) ? [article] : []}};
    const service = createArticlePrefetch({env, progress: {activeForegroundRequests: 0}, googleNews: {},
        getCachedArticleMetadata: async () => { metadataReads++; return { fresh: false }; },
        getCachedArticle: async () => null, waitForHttpIdle: async () => {}, getArticleFetchPolicy: async () => policy,
        fetchParsedArticleByStrategy: async (strategy, link, resolved) => {
            assert.equal(resolved, policy);
            calls.push({strategy, link, lane: getCurrentArticleFetchLaneContext().lane});
            return {title: article.title, content: '<p>Fetched article content.</p>'};
        }, cacheArticleResult: async () => notify(), requiresIndependentDeletionConfirmation: () => false});
    const currentUrl = 'https://example.com/current';
    assert.deepEqual(await service.triggerNextFiveArticlesPrefetch(currentUrl, true, [article]), [
        {url: article.link, isCached: false}
    ]);
    assert.equal(metadataReads, 1);
    assert.deepEqual(await service.triggerNextFiveArticlesPrefetch(currentUrl, false, [article], {reportCacheStatus: false}), []);
    let timeout;
    try {
        await Promise.race([cached, new Promise((_, reject) => {timeout = setTimeout(() => reject(Error('Prefetch never dispatched')), 3000);})]);
    } finally {clearTimeout(timeout);}
    await service.runUniversalTabPrefetch(env);
    assert.equal(calls.length, 1, 'the pre-upgrade persisted queue is ignored');
    matchVersion = 1;
    await service.runUniversalTabPrefetch(env);
    assert.deepEqual(calls, [
        {strategy: 'direct', link: article.link, lane: 'p2'},
        {strategy: 'direct', link: article.link, lane: 'p4'}
    ]);
    assert.equal(metadataReads, 1);
});
