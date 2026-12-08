import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { selectUniversalPrefetchTargets } from '../src/feeds/prefetch-targets.js';
import { reconcileFeedPublication } from '../src/feeds/publication.js';
import { createFeedSync } from '../src/feeds/sync.js';
import registry from '../src/sources/index.js';
import { addMemoryUpdates } from './helpers/memory-updates.js';

const baselineRoot = process.env.RSS_PAUSE_BASELINE_ROOT;
const baseline = file => import(pathToFileURL(join(baselineRoot, 'src', file)));
const now = Date.parse('2026-11-05T12:00:00Z');
const feed = { url: 'https://example.test/rss', title: 'Example', category: 'Original category' };
const secondFeed = { url: 'https://secondary.test/rss', title: 'Second', category: 'News' };
const google = 'https://news.google.com/read/mockArticle';
const article = (id, fields = {}) => ({ link: 'https://example.test/' + id, title: id,
    feedUrl: feed.url, feedTitle: feed.title, feedIcon: '/icon.png', pubDate: '2026-11-05T10:00:00Z',
    category: 'News', ...fields });

test('prefetch preserves per-list ordering, blocked-lead policy and link-only Smart behavior', async () => {
    const articles = [
        article('reddit', { link: 'https://www.reddit.com/r/example/comments/1', views: 200 }),
        article('invalid', { pubDate: 'invalid', views: 40 }),
        article('same-date-first', { clicks: 2, views: 7 }),
        article('same-date-second', { views: 7, clicks: 2 }),
        article('missing', { pubDate: undefined, category: 'Local' }),
        article('week', { pubDate: '2026-11-01T10:00:00Z', views: 70, category: 'Local' }),
        article('tie', { pubDate: '2026-11-01T10:00:00Z', views: 70, category: 'Local' }),
        article('null-date', { pubDate: null, category: 'Local' }),
        article('epoch', { pubDate: '', category: 'Local' }),
        article('blocked-standard', { description: 'Blocked &amp; phrase' }),
        article('alias-only', { link: '', originalLink: 'https://example.test/alias-only', category: 'Word' })
    ];
    const clusters = [
        article('blocked-lead', { smartCategory: 'tech', hotness: 20, title: 'Blocked & phrase',
            relatedArticles: [article('unblocked-member')] }),
        article('smart-first', { smartCategory: 'tech', hotness: 5, content: 'editorial summary', verification: {},
            relatedArticles: [article('blocked-member', { content: 'Blocked & phrase' })] }),
        article('duplicate-smart', { ...articles[2], smartCategory: 'news_global', hotness: 3 }),
        article('smart-invalid', { smartCategory: 'tech', hotness: 5, pubDate: 'invalid' }),
        article('smart-other', { smartCategory: 'sports', hotness: 11, relatedArticles: [article('unrelated')] }),
        article('smart-missing', { smartCategory: 'tech', hotness: 5, pubDate: undefined })
    ];
    const links = clusters.map(({link, relatedArticles}) => ({
        link, ...(relatedArticles && {relatedArticles: relatedArticles.map(member => ({link: member.link}))})
    }));
    const keywords = ['blocked & phrase'];
    const targets = selectUniversalPrefetchTargets(articles, clusters, keywords, now);
    assert.deepEqual(targets.map(row => row.title), ['same-date-first', 'smart-first', 'smart-invalid',
        'smart-missing', 'invalid', 'same-date-second', 'alias-only', 'week', 'tie', 'missing', 'null-date', 'epoch']);
    const linkTargets = selectUniversalPrefetchTargets(articles, links, keywords, now);
    assert.deepEqual(linkTargets, selectUniversalPrefetchTargets(articles, [], keywords, now));
    assert.ok(linkTargets.every(row => !row.title.startsWith('smart-')));
    if (baselineRoot) {
        const old = (await baseline('feeds/prefetch-targets.js')).selectUniversalPrefetchTargets;
        for (const date of [now, -1]) {
            for (const data of [clusters, links]) {
                for (const blocked of [[], keywords]) {
                    assert.deepEqual(selectUniversalPrefetchTargets(articles, data, blocked, date),
                        old(articles, data, blocked, date));
                }
            }
        }
    }
});

test('writer reconciliation preserves fields, duplicate precedence, aliases and state pruning', async () => {
    const voz = 'https://voz.vn/t/example.12345';
    const current = {
        feeds: [feed, secondFeed],
        articles: [
            article('story', { guid: 'wire-id', originalLink: google, image: 'https://image.test/story.jpg',
                googleNewsDecodeSource: 'offline', viewCount: 400, replyCount: 23 }),
            article('voz', { link: voz + '/unread', guid: 'thread', title: 'Thread', createDate: '2025-01-01',
                replyCount: 100, viewCount: 1200, image: '' }),
            article('case-old', { title: 'Same Title', pubDate: '2026-11-04', viewCount: 60 }),
            article('case-new', { title: 'SAME TITLE', pubDate: '2026-11-02', replyCount: 11 })
        ],
        boardStates: [voz + '/page-10'],
        readStates: [google + '/', voz, 'https://example.test/nested/#tracker', 'https://example.test/drop'],
        savedStates: [voz + '/latest'],
        hiddenStates: [google, 'https://example.test/drop'],
        smartClusters: [{ link: 'https://example.test/lead', relatedArticles: [{ link: 'https://example.test/nested' }] }],
        smartRawArticles: [{ link: 'https://example.test/raw' }]
    };
    const incoming = [
        article('wrapper', { link: google + '?oc=5', guid: 'wire-id', pubDate: '2026-11-06' }),
        article('voz2', { link: voz + '/unread', guid: 'thread', title: 'Thread', pubDate: '2026-11-07',
            replyCount: 10, viewCount: 40, rssFallbackMap: 'https://rss.test/alternative.jpg' }),
        article('different-link', { guid: 'thread', pubDate: '2026-11-03', replyCount: 102, viewCount: 1300 }),
        article('same-link', { link: voz + '/unread', pubDate: '2026-11-01', replyCount: 103 })
    ];
    const feeds = [{ ...feed, title: 'Inferred title', icon: '/better.png' }];
    const run = reconcile => reconcile(structuredClone(current), structuredClone(incoming), feeds);
    const result = run(reconcileFeedPublication);
    assert.equal(result.articles.length, 3);
    const [thread, repaired, titled] = result.articles;
    assert.equal(thread.link, voz + '/unread');
    assert.equal(thread.replyCount, 103);
    assert.equal(thread.viewCount, 1300);
    assert.equal(thread.createDate, '2025-01-01');
    assert.equal(thread.image, '/api/og-image?url=' + encodeURIComponent(voz) +
        '&rss=https%3A%2F%2Frss.test%2Falternative.jpg&icon=%2Ficon.png');
    assert.equal(repaired.link, current.articles[0].link);
    assert.equal(repaired.originalLink, google);
    assert.equal(repaired.viewCount, 400);
    assert.equal(titled.title, 'Same Title');
    assert.equal(titled.replyCount, 11);
    assert.deepEqual(JSON.parse(result.changes.readStates), current.readStates.slice(0, 3));
    assert.deepEqual(JSON.parse(result.changes.hiddenStates), [google]);
    if (baselineRoot) assert.deepEqual(result, run((await baseline('feeds/publication.js')).reconcileFeedPublication));

    // A wrapper can be matched solely by its normalized link when no GUID is available.
    const matchAlias = reconcile => reconcile({
        feeds: [feed],
        articles: [article('destination', { originalLink: google, googleNewsDecodeSource: 'offline' })],
        readStates: [google + '#reader']
    }, [article('fresh alias', { link: google + '#rss', pubDate: '2026-11-06' })], []);
    const alias = matchAlias(reconcileFeedPublication);
    assert.equal(alias.articles.length, 1);
    assert.equal(alias.articles[0].link, article('destination').link);
    assert.equal(alias.articles[0].title, 'fresh alias');
    assert.equal(alias.articles[0].originalLink, google);
    assert.equal(alias.changes.readStates, undefined);
    if (baselineRoot) {
        assert.deepEqual(alias, matchAlias((await baseline('feeds/publication.js')).reconcileFeedPublication));
    }
});

test('opening history accepts frozen shared rows and an older full refresh preserves a scoped VOZ publication', async t => {
    t.mock.method(globalThis, 'fetch', async () => new Response('', {status: 404}));
    const vozFeed = { ...feed, url: 'https://voz.vn/f/specification.123/index.rss', title: 'VOZ' };
    const vozLink = 'https://voz.vn/t/example.12345';
    const opening = article('opening', { link: vozLink, feedUrl: vozFeed.url, pubDate: '2026-11-04T10:00:00Z',
        image: 'https://example.test/old.jpg', replyCount: 3, viewCount: 40, createDate: '2026-11-01' });
    const unrelated = article('other-opening', { link: 'https://secondary.test/other', feedUrl: secondFeed.url,
        image: '', pubDate: '2026-11-01T10:00:00Z' });
    async function run(create, sources, shared) {
        const values = { feeds: [vozFeed, secondFeed].map(row => ({...row})), articles: [opening, unrelated] };
        let notify, release, calls = 0;
        const started = new Promise(resolve => { notify = resolve; });
        const gate = new Promise(resolve => { release = resolve; });
        const handler = sources.getHandler.bind(sources);
        const mock = t.mock.method(sources, 'getHandler', url => {
            if (url === vozFeed.url) return { fetchFeed: async () => {
                const full = ++calls === 1;
                if (full) { notify(); await gate; }
                return { items: [{ link: vozLink, title: full ? 'Old fetch' : 'Scoped fetch', content: 'body',
                    pubDate: full ? '2026-11-05T10:00:00Z' : '2026-11-06T10:00:00Z',
                    replyCount: full ? 1 : 109, viewCount: full ? 1 : 405 }] };
            } };
            if (url === secondFeed.url) return { fetchFeed: async () => ({ items: [{
                link: unrelated.link, title: 'Full refresh item', pubDate: '2026-11-03T08:00:00Z'
            }] }) };
            return handler(url);
        });
        const reads = [];
        const db = addMemoryUpdates({
            get: async (key, options) => {
                if (key !== 'articles') return structuredClone(values[key]);
                reads.push(options.shared);
                return Object.freeze(values.articles.map(row => Object.freeze(structuredClone(row))));
            },
            putMany: async changes => {
                for (const [key, value] of Object.entries(changes)) values[key] = JSON.parse(value);
            }
        }, values);
        const env = { RSS_DATA: db };
        const sync = create({ env, CF_PROXY_BASE: 'https://proxy.invalid/?url=', recordFetch() {},
            hasOnlyOpenCliFetchMethod: () => false, prefetchOpenCliOnlyArticles: async () => {},
            reconcileAllConfiguredSourceFetchMethods: async () => {} });
        try {
            const full = sync.syncFeeds(env);
            await started;
            // Change the durable history after the full refresh opened its snapshot.
            values.articles = [{ ...opening, image: 'https://example.test/writer.jpg',
                viewCount: 75, replyCount: 13 }, unrelated];
            const scoped = await sync.syncFeeds(env, vozFeed.url, null, null, {
                manualRefreshScopes: [{ type: 'feed', url: vozFeed.url }]
            });
            release();
            assert.deepEqual((await full).logs, []);
            assert.deepEqual(scoped.logs, []);
            assert.deepEqual(reads, [shared, shared]);
            return values;
        } finally { release(); mock.mock.restore(); }
    }
    const result = await run(createFeedSync, registry, true);
    const saved = result.articles.find(row => row.feedUrl === vozFeed.url);
    assert.equal(saved.title, 'Scoped fetch');
    assert.equal(saved.image, 'https://example.test/writer.jpg');
    assert.equal(saved.pubDate, '2026-11-06T10:00:00.000Z');
    assert.equal(saved.replyCount, 109);
    assert.equal(saved.viewCount, 405);
    assert.equal(saved.createDate, opening.createDate);
    assert.ok(result.articles.some(row => row.title === 'Full refresh item' && row.image.startsWith('/api/og-image')));
    if (baselineRoot) {
        const { createFeedSync: original } = await baseline('feeds/sync.js');
        const { default: baseRegistry } = await baseline('sources/index.js');
        assert.deepEqual(result, await run(original, baseRegistry, undefined));
    }
});
