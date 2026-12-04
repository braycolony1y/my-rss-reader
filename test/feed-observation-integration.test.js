import { addMemoryUpdates } from './helpers/memory-updates.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createFeedSync} from '../src/feeds/sync.js';
import {createGoogleNewsResolver} from '../src/articles/google-news.js';
import registry from '../src/sources/index.js';

test('RSS commits one Board observation for completed feeds before publishing the refreshed corpus', async t => {
    const feeds = ['first', 'failed', 'last'].map(name => ({url: `https://${name}.example.test/rss`, title: name}));
    const values = {feeds, articles: []}, events = [];
    t.mock.method(registry, 'getHandler', () => ({fetchFeed: async url => {
        if (url.includes('failed')) throw Error('Feed unavailable');
        return {title: 'Fixture', items: [{link: url + '/article', title: 'Stable article', content: 'Body',
            image: 'https://example.test/photo.jpg', pubDate: '2026-10-12T00:00:00Z'}]};
    }}));
    const env = {RSS_DATA: {
        get: async key => structuredClone(values[key] || []),
        putMany: async changes => {events.push('publish'); for (const [key, value] of Object.entries(changes)) values[key] = JSON.parse(value);}
    }};
    const observations = [];
    addMemoryUpdates(env.RSS_DATA, values);
    const service = createFeedSync({env, recordFetch() {}, hasOnlyOpenCliFetchMethod: () => false,
        prefetchOpenCliOnlyArticles: async () => {}, computeUniversalPrefetchList: async () => [],
        reconcileAllConfiguredSourceFetchMethods: async () => {},
        observeCacheArticles: async articles => {observations.push(articles); events.push('observe');}
    });
    const result = await service.syncFeeds(env);
    assert.equal(observations.length, 1);
    assert.deepEqual(observations[0].map(article => article.feedUrl), [feeds[0].url, feeds[2].url]);
    assert.deepEqual(events, ['observe', 'publish']);
    assert.equal(values.articles.length, 2);
    assert.match(result.logs[0].Issue, /Feed unavailable/);
});

test('RSS stores the same canonical Google News destination as record repair', async t => {
    const { applyGoogleNewsDestinations } = await import('../src/articles/google-news-repair.js');
    const feedUrl = 'https://news.google.com/rss/search?q=site%3Aexample.test';
    const wrapper = 'https://news.google.com/read/mockArticle';
    const wrongWrapper = 'https://news.google.com/read/mockWrong';
    const decoded = 'https://example.test/story?ref=feed&sig=%2f+~&utm_medium=rss&gclid=123#part';
    const expected = 'https://example.test/story?sig=%2f+~';
    const values = { feeds: [{ url: feedUrl, title: 'Test' }], articles: [] };
    t.mock.method(registry, 'getHandler', url => url === feedUrl ? ({
        fetchFeed: async () => ({ items: [wrapper, wrongWrapper].map((link, index) => ({
            link, title: 'Story ' + index, pubDate: new Date().toISOString(), imageUrl: 'https://example.test/photo.jpg'
        })) })
    }) : null);
    const db = {
        get: async key => structuredClone(values[key] || []),
        putMany: async changes => {
            for (const [key, value] of Object.entries(changes)) values[key] = JSON.parse(value);
        }
    };
    addMemoryUpdates(db, values);
    const sync = createFeedSync({ env: { RSS_DATA: db }, recordFetch() {}, hasOnlyOpenCliFetchMethod: () => false,
        prefetchOpenCliOnlyArticles: async () => {}, reconcileAllConfiguredSourceFetchMethods: async () => {},
        googleDecoder: { decodeBatch: async () => [
            { status: true, source_url: wrapper, decoded_url: decoded, source: 'offline' },
            { status: true, source_url: wrongWrapper, decoded_url: 'https://unrelated.test/wrong' }
        ] }
    });
    assert.deepEqual((await sync.syncFeeds({ RSS_DATA: db })).logs, []);
    const repaired = { link: wrapper, feedUrl };
    assert.equal(applyGoogleNewsDestinations(repaired, { [wrapper]: { resolvedUrl: decoded, source: 'offline' } }), true);
    assert.equal(repaired.link, expected);
    assert.equal(values.articles.find(item => item.originalLink === wrapper).link, expected);
    assert.equal(values.articles.find(item => item.originalLink === wrongWrapper).link, wrongWrapper);
});

test('RSS fallbacks use writer-current article history when it changes during the fetch', async t => {
    const feedUrl = 'https://example.test/rss';
    const link = 'https://example.test/story';
    const old = { link, feedUrl, title: 'Story', image: 'https://example.test/old.jpg', pubDate: '2026-10-12T00:00:00Z' };
    const latest = { ...old, image: 'https://example.test/new.jpg', pubDate: '2026-10-13T00:00:00Z',
        viewCount: 50, replyCount: 5, createDate: '2026-10-11T00:00:00Z' };
    const values = { feeds: [{ url: feedUrl, title: 'Feed' }], articles: [old] };
    t.mock.method(registry, 'getHandler', url => url === feedUrl ? {
        fetchFeed: async () => {
            values.articles = [latest];
            return { items: [{ link, title: 'Story', content: 'Fetched' }] };
        }
    } : null);
    const db = addMemoryUpdates({
        get: async key => structuredClone(values[key]),
        putMany: async changes => {
            for (const [key, value] of Object.entries(changes)) values[key] = JSON.parse(value);
        }
    }, values);
    const env = { RSS_DATA: db };
    const service = createFeedSync({ env, recordFetch() {}, hasOnlyOpenCliFetchMethod: () => false,
        prefetchOpenCliOnlyArticles: async () => {} });
    assert.deepEqual((await service.syncFeeds(env, feedUrl)).logs, []);
    const [article] = values.articles;
    assert.equal(article.content, 'Fetched');
    for (const key of ['image', 'pubDate', 'createDate', 'replyCount', 'viewCount']) assert.equal(article[key], latest[key], key);
});

test('RSS publication keeps images resolved after Google News wrapper ingest', async t => {
    const feedUrl = 'https://news.google.com/rss/search?q=site%3Aexample.test';
    const cachedImage = 'https://example.test/photo.jpg';
    const fixtures = ['cached', 'uncached'].map(name => {
        const link = `https://example.test/${name}`;
        return {
            wrapper: `https://news.google.com/read/${name}`, link,
            thumbnail: `https://lh3.googleusercontent.com/${name}`,
            image: name === 'cached' ? cachedImage : `/api/og-image?url=${encodeURIComponent(link)}`
        };
    });
    const values = { feeds: [{ url: feedUrl, title: 'Feed' }], articles: [] };
    t.mock.method(registry, 'getHandler', url => url === feedUrl ? {
        fetchFeed: async () => ({ items: fixtures.map(({ wrapper, thumbnail }) => ({
            link: wrapper, title: wrapper, imageUrl: thumbnail
        })) })
    } : null);
    const db = addMemoryUpdates({
        get: async key => structuredClone(values[key]),
        getEntries: async () => Object.fromEntries(fixtures.map(({ wrapper, link }) =>
            [wrapper, { resolvedUrl: link, source: 'offline', cachedAt: Date.now() }])),
        putMany: async changes => {
            for (const [key, value] of Object.entries(changes)) values[key] = JSON.parse(value);
        }
    }, values);
    const env = { RSS_DATA: db };
    const resolver = createGoogleNewsResolver({ env,
        getLastKnownCachedArticle: async link => link === fixtures[0].link ? { image: cachedImage } : null });
    const sync = createFeedSync({ env, recordFetch() {}, hasOnlyOpenCliFetchMethod: () => false,
        googleDecoder: { decodeBatch: async () => [] },
        prefetchOpenCliOnlyArticles: async () => {},
        observeCacheArticles: async articles => {
            assert.deepEqual(articles.map(article => article.image), fixtures.map(({ thumbnail }) => thumbnail));
            assert.ok(articles.every(article => !Object.hasOwn(article, 'ingestImage')));
            assert.deepEqual(await resolver.resolveSmartArticleDestinations([{ articles }]), { attempted: 2, resolved: 2 });
        }
    });
    assert.deepEqual((await sync.syncFeeds(env, feedUrl)).logs, []);
    for (const { link, wrapper, image } of fixtures) {
        const article = values.articles.find(item => item.originalLink === wrapper);
        assert.equal(article.link, link);
        assert.equal(article.image, image);
        assert.equal(Object.hasOwn(article, 'ingestImage'), false);
    }
});
