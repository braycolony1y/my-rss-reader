import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createArticlePresentation } from '../src/articles/presentation.js';
import { createStoriesRanking } from '../src/ranking/story-ranking-service.js';
import { rankClassicStories } from '../src/ranking/classic.js';
import { buildStorySection, filterStorySection, storyViewPage } from '../src/ranking/story-section.js';
import { NormalizedSet, normalizeStateUrl } from '../src/utils/article-utils.js';
import { unit } from '../src/ranking/features.js';
import { runSynchronously } from '../src/utils/yield-budget.js';

const date = 1795342278920;
const article = (id, extra = {}) => ({ link: `https://example.com/${id}`, title: id,
    smartCategory: 'news_global', pubDate: new Date(date - 3600000).toISOString(), image: 'https://example.com/photo.jpg', ...extra });

function fixture(vectors = { get: () => null, warm: () => null }) {
    const state = { smartClusters: [article('Central bank cuts rates'), article('Earthquake forces evacuation')],
        smartRawArticles: [], smartClusterVersion: 'v1', readStates: [], hiddenStates: [], blockedArticleKeywords: [], unavailableSourceUrls: [] };
    const db = { get: async key => state[key] };
    const storiesRanking = createStoriesRanking({ db, vectors, clock: () => date });
    const presentation = createArticlePresentation({ env: { RSS_DATA: db }, storiesRanking });
    const request = async (query = {}, response = new EventEmitter()) => {
        let result;
        await presentation.serveSmartData({ query: { filterValue: 'news_global', ...query } },
            Object.assign(response, { setHeader() {}, json(value) { result = value; } }));
        return result;
    };
    return { state, presentation, request };
}

const rankedFields = articles => articles.map(a => [a.link, a.ranking, a.hotness, a.hotnessLabel]);

test('precomputed Stories order and scores match a full rank after read, hidden and blocked changes', () => {
    const stories = Array.from({ length: 24 }, (_, i) => article(`story-${i}`, {
        clusterId: `story-${i}`, isCluster: true, title: `Central bank cuts rates, report ${i}`,
        pubDate: new Date(date - (120 - i) * 60000).toISOString(), n: i
    }));
    const lead = stories[18], related = article('promoted', {
        title: 'Central bank approved new interest rates', pubDate: new Date(date - 3600000).toISOString(), n: 25
    });
    lead.relatedArticles = [related];
    stories[20].description = 'Block this article';
    const vectors = Array.from({ length: 26 }, (_, i) => unit(new Float32Array([
        i === 25 ? 0.2 : 0.86 + (i % 5) * 0.02, 0.2 + (i % 7) * 0.04, 0.1 + (i % 3) * 0.15
    ])));
    const vectorOf = a => vectors[a.n];
    for (const destination of ['news_global', 'news_vietnam']) {
        const section = runSynchronously(buildStorySection(stories, destination, date, vectorOf, 'stories'));
        const options = { destination, now: date, vectorOf };
        const unfiltered = runSynchronously(filterStorySection(section, {
            readSet: new Set(), hiddenSet: new Set(), keywords: [], searchQuery: ''
        }));
        assert.deepEqual(rankedFields(storyViewPage(unfiltered, 0, 100, new NormalizedSet())),
            rankedFields(rankClassicStories(stories, options)));

        // Remove enough close predecessors to exhaust some of the cached
        // neighbor lists. Promoting a related item also changes the vector and time.
        const read = stories.slice(1, 13);
        const input = stories.filter(a => !read.includes(a) && a !== stories[20]).map(a => a === lead
            ? { ...lead, ...related, relatedArticles: [], clusterId: lead.clusterId, clusterCount: 1 } : a);
        const view = runSynchronously(filterStorySection(section, {
            readSet: new Set(read.map(a => normalizeStateUrl(a.link))),
            hiddenSet: new Set([normalizeStateUrl(lead.link)]), keywords: ['block this article'], searchQuery: ''
        }));
        const expected = rankClassicStories(input, options);
        assert.deepEqual(rankedFields(storyViewPage(view, 0, 100, new NormalizedSet())), rankedFields(expected));
        assert.notDeepEqual(expected.map(a => a.ranking), rankClassicStories(stories, options).map(a => a.ranking));
    }
});

test('incremental novelty reuses exact comparisons and preserves order across replacements and time ties', () => {
    const stories = Array.from({ length: 40 }, (_, i) => article(`story-${i}`, { n: i, clusterId: `s-${i}` }));
    const vectors = stories.map(({ n }) => unit(new Float32Array([Math.sin(n), Math.cos(n), 1])));
    const vectorOf = a => vectors[a.n];
    const build = (input, prior) => runSynchronously(buildStorySection(input, 'news_global', date, vectorOf, 'stories', prior));
    const before = build(stories);
    const same = build(stories, before);
    assert.equal(before.comparisons, 780);
    assert.equal(same.comparisons, 0);
    assert.deepEqual(same.order, before.order);
    const input = [stories[1], stories[0], ...stories.slice(3), { ...stories[2], clusterId: 'new', title: 'Replacement' }];
    const incremental = build(input, before);
    const fresh = build(input);
    assert.deepEqual(incremental.order, fresh.order);
    assert.deepEqual(incremental.entries.map(e => e.score), fresh.entries.map(e => e.score));
});

test('cold requests and disconnects never wait for or duplicate a base build', async () => {
    const warming = Promise.withResolvers();
    let warms = 0;
    const f = fixture({ get: () => null, warm: () => { warms++; return warming.promise; } });
    const building = f.presentation.startStoriesRanking();
    const response = new EventEmitter();
    const disconnected = f.request({}, response);
    response.emit('close');
    assert.equal(await disconnected, undefined);
    const pages = await Promise.all([f.request(), f.request({ hideRead: 'true' }), f.request({ filterValue: 'tech_global' })]);
    assert.ok(pages.every(page => page.rankingVersion === null && page.rankingStale && !page.articles.length));
    warming.resolve();
    await building;
    const ready = await f.request();
    assert.equal(ready.rankingVersion, 'v1');
    assert.equal(ready.rankingStale, false);
    assert.equal(ready.articles.length, 2);
    assert.equal(warms, 1);
});

test('new publications immediately serve the previous ranking with current filters and pin pagination', async () => {
    let wait;
    const f = fixture({ get: () => null, warm: () => wait?.promise });
    await f.presentation.startStoriesRanking();
    const first = await f.request({ limit: '1' });
    f.state.smartClusterVersion = 'v2';
    f.state.smartRawArticles = [article('New report')];
    wait = Promise.withResolvers();
    const building = f.presentation.refreshStoriesRanking();
    const stale = await f.request();
    assert.equal(stale.rankingVersion, 'v1');
    assert.equal(stale.latestSmartVersion, 'v2');
    assert.equal(stale.rankingStale, true);
    assert.equal(stale.articles.length, 2);
    f.state.hiddenStates = [first.articles[0].link];
    assert.equal((await f.request()).articles.length, 1);
    f.state.hiddenStates = [];
    wait.resolve();
    await building;
    const fresh = await f.request();
    assert.equal(fresh.rankingStale, false);
    assert.equal(fresh.rankingVersion, 'v2');
    assert.equal(fresh.articles.length, 3);
    const second = await f.request({ smartView: first.smartViewToken, page: '2', limit: '1' });
    assert.equal(second.rankingVersion, 'v1');
    assert.equal(second.viewReset, false);
    assert.equal(second.articles.length, 1);
    assert.notEqual(second.articles[0].link, first.articles[0].link);
});

test('an explicit refresh waits for the generation queued behind an in-flight build', async t => {
    const firstWarm = Promise.withResolvers(), entered = Promise.withResolvers();
    const secondWarm = Promise.withResolvers(), secondEntered = Promise.withResolvers();
    let attempts = 0;
    const state = { smartClusterVersion: 'v1', smartClusters: [article('Old')], smartRawArticles: [] };
    const db = { get: async key => state[key] };
    const ranking = createStoriesRanking({ db, background: false, vectors: { get: () => null, warm() {
        if (++attempts === 1) { entered.resolve(); return firstWarm.promise; }
        secondEntered.resolve();
        return secondWarm.promise;
    } } });
    t.after(() => ranking.close());
    const first = ranking.start();
    await entered.promise;
    state.smartClusterVersion = 'v2';
    state.smartClusters = [article('New')];
    let finished = false;
    const second = ranking.refresh().then(result => { finished = true; return result; });
    firstWarm.resolve();
    assert.equal((await first).metadata.version, 'v1');
    await secondEntered.promise;
    assert.equal(finished, false);
    secondWarm.resolve();
    assert.equal((await second).metadata.version, 'v2');
});

test('cached Stories views invalidate for read, blocked keyword, hidden and unavailable state', async () => {
    const f = fixture();
    const originalLink = 'https://news.google.com/read/example';
    f.state.smartClusters[0].originalLink = originalLink;
    await f.presentation.startStoriesRanking();
    const ready = await f.request({ hideRead: 'true' });
    f.state.readStates = [originalLink];
    assert.equal((await f.request({ hideRead: 'true' })).articles.length, 1);
    assert.equal((await f.request()).articles.length, 2);
    f.state.hiddenStates = [originalLink];
    assert.equal((await f.request({ smartView: ready.smartViewToken, hideRead: 'true' })).viewReset, true);
    assert.equal((await f.request()).articles.length, 1);
    f.state.hiddenStates = [];
    f.state.blockedArticleKeywords = ['earthquake'];
    assert.deepEqual((await f.request()).articles.map(a => a.title), ['Central bank cuts rates']);
    f.state.blockedArticleKeywords = [];
    f.state.unavailableSourceUrls = [f.state.smartClusters[0].link];
    assert.equal((await f.request()).articles.find(a => a.link === f.state.smartClusters[0].link).sourceDeleted, true);
});

test('lean Stories returns authoritative read and hidden state without metadata', async () => {
    const f = fixture();
    f.state.userPreferences = { example: 'large preference map' };
    f.state.feeds = [{ url: 'https://example.com/rss' }];
    await f.presentation.startStoriesRanking();
    assert.deepEqual((await f.request()).userPreferences, f.state.userPreferences);
    const lean = await f.request({ lean: '1' });
    assert.equal(lean.userPreferences, undefined);
    assert.equal(lean.feeds, undefined);
    assert.deepEqual(lean.readStates, []);
    assert.deepEqual(lean.hiddenStates, []);
});

test('a source snapshot crossing a publish is retried before the ranking becomes ready', async () => {
    const old = article('Old story');
    const fresh = article('Replacement story');
    let version = 'old', clusterReads = 0;
    const presentation = createArticlePresentation({ rankingVectors: { get: () => null, warm() {} },
        env: { RSS_DATA: { async get(key) {
            if (key === 'smartClusterVersion') return version;
            if (key !== 'smartClusters') return null;
            clusterReads++;
            if (version === 'old') { version = 'new'; return [old]; }
            return [fresh];
        } } } });
    await presentation.startStoriesRanking();
    let result;
    await presentation.serveSmartData({ query: { filterValue: 'news_global' } }, { setHeader() {}, json(value) { result = value; } });
    assert.equal(clusterReads, 2);
    assert.equal(result.smartClusterVersion, 'new');
    assert.deepEqual(result.articles.map(a => a.link), [fresh.link]);
});
