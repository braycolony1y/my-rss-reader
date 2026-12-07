import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabaseTransactionQueue } from '../src/database/transaction-queue.js';
import { createPersonalArticleHydrator } from '../src/feeds/personal-articles.js';
import { createFilteredFeedSnapshot, createForumViews } from '../src/feeds/tab-view-cache.js';

test('a user write passes unrelated queued work and preserves conflicting transaction order', async () => {
    const queue = createDatabaseTransactionQueue();
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const first = queue.run(async () => { started.resolve(); await release.promise; }, { keys: ['smartClusters'] });
    await started.promise;
    const order = [];
    const smart = queue.run(() => order.push('smart'), { keys: ['smartTopPrefilterState'] });
    const feed = queue.run(() => order.push('feed'), { keys: ['articles', 'readStates'] });
    const read = queue.run(() => order.push('read'), { keys: ['readStates'], priority: true });
    const saved = queue.run(() => order.push('saved'), { keys: ['savedStates'], priority: true });
    release.resolve();
    await Promise.all([first, smart, feed, read, saved]);
    assert.deepEqual(order, ['smart', 'feed', 'read', 'saved']);
    const order2 = [];
    const normal = queue.run(() => order2.push('smart'), { keys: ['smartClusters'] });
    const priority = queue.run(() => order2.push('read'), { keys: ['readStates'], priority: true });
    await Promise.all([normal, priority]);
    assert.deepEqual(order2, ['read', 'smart']);
});

test('personal hydration is single flight and invalidates only on its inputs', async () => {
    const revisions = { smartClusters: 1, smartRawArticles: 1, cacheMembers: 1 };
    const lookups = [];
    const db = {
        collectionRevisions: async keys => keys.map(key => revisions[key]),
        findArticles: async (key, { normalizedLinks }) => {
            lookups.push(key);
            return key === 'smartRawArticles' ? normalizedLinks.map(link => ({ link, title: 'Saved' })) : [];
        },
        get: async key => { assert.equal(key, 'cacheMembers'); return {}; }
    };
    const hydrate = createPersonalArticleHydrator(db);
    const input = { articles: [], wanted: new Set(['https://example.test/saved']), filterType: 'saved',
        keywordSignature: '[]', articleIsBlocked: () => false };
    const [first, joined] = await Promise.all([hydrate(input), hydrate(input)]);
    assert.equal(first, joined);
    assert.deepEqual(lookups, ['smartClusters', 'smartRawArticles']);
    revisions.cacheMembers++;
    assert.equal(await hydrate(input), first);
    revisions.smartRawArticles++;
    assert.notEqual(await hydrate(input), first);
    const beforeKeyword = await hydrate(input);
    assert.deepEqual(await hydrate({ ...input, keywordSignature: '["saved"]', articleIsBlocked: () => true }), []);
    assert.equal(beforeKeyword.length, 1);
    assert.notEqual(await hydrate({ ...input, articles: [] }), first);
});

test('keyword additions cache normalized text and removals restore the base article', async () => {
    let reads = 0;
    const articles = [{ get title() { reads++; return 'Cà phê'; } }, { title: 'Điện thoại' }, { title: 'Bóng đá' }];
    const view = createFilteredFeedSnapshot();
    const first = await view(articles, ['cà phê']);
    const initialReads = reads;
    assert.deepEqual(first, articles.slice(1));
    const second = await view(articles, ['cà phê', 'bóng đá']);
    assert.deepEqual(second, [articles[1]]);
    assert.equal(reads, initialReads);
    assert.equal(await view(articles, ['bóng đá', 'cà phê']), second);
    assert.equal((await view(articles, ['bóng đá']))[0], articles[0]);
    assert.equal(reads, initialReads);
});

test('Forum cache reflects hidden state, article publication and the rolling week boundary', () => {
    const now = Date.UTC(2026, 11, 6);
    const article = (link, days, replyCount) => ({ link, feedUrl: '/diem-bao.33', replyCount,
        createDate: new Date(now - days * 86400000).toISOString() });
    const first = article('first', 7, 90), second = article('second', 1, 5);
    const articles = [first, second], hidden = new Set(), view = createForumViews();
    const result = view(articles, hidden, 'hot_week', now);
    assert.equal(view(articles, hidden, 'hot_week', now), result);
    assert.notEqual(view(articles, hidden, 'hot_week', now + 1), result);
    assert.deepEqual(view(articles, new Set(['first']), 'hot_week', now), [second]);
    assert.deepEqual(view([first], hidden, 'hot_week', now), [first]);
});

test('peer state card requests resolve just the requested saved article and honor keyword changes', async () => {
    const link = 'https://example.test/off-page', blocked = 'https://example.test/blocked';
    const values = { savedStates: [link, blocked], hiddenStates: [], blockedArticleKeywords: ['banned'] };
    const lookups = [], routes = new Map();
    const { registerDataRoutes } = await import('../src/routes/data-routes.js');
    registerDataRoutes({
        app: { get() {}, post: (path, ...handlers) => routes.set(path, handlers.at(-1)) },
        env: { RSS_DATA: {
            getMany: async keys => Object.fromEntries(keys.map(key => [key, values[key]])),
            findArticles: async (key, { normalizedLinks }) => {
                lookups.push([key, normalizedLinks]);
                return key === 'smartRawArticles' ? [{ link, title: 'Saved' }, { link: blocked, title: 'Banned story' }] : [];
            }
        } },
        prepareArticlesForClient: async articles => articles
    });
    let result;
    await routes.get('/api/data/state-cards')({ body: { filterType: 'saved', links: [link, blocked] } },
        { json(value) { result = value; } });
    assert.deepEqual(result, { articles: [{ link, title: 'Saved' }] });
    assert.deepEqual(lookups, ['articles', 'smartClusters', 'smartRawArticles'].map(key => [key, [link, blocked]]));
});

test('Board folder cards retry failed preferences reads without discarding a newer cached revision', async () => {
    const article = { link: 'https://example.test/board', title: 'Board article' };
    const failure = Object.assign(Error('Reader worker exited'), { code: 'SQLITE_READER_EXIT' });
    const routes = new Map();
    let reads = 0, revision = 1;
    const pending = Promise.withResolvers(), started = Promise.withResolvers();
    const { registerDataRoutes } = await import('../src/routes/data-routes.js');
    registerDataRoutes({
        app: { get() {}, post: (path, ...handlers) => routes.set(path, handlers.at(-1)) },
        env: { RSS_DATA: {
            getMany: async () => ({ boardStates: [article.link] }),
            collectionRevisions: async () => [revision],
            async getEntries() {
                if (++reads === 1) throw failure;
                if (revision === 2) {
                    started.resolve();
                    return pending.promise;
                }
                return { boardFolderMappings: { [article.link]: 'research' } };
            },
            findArticles: async key => key === 'articles' ? [article] : [],
            get: async () => ({})
        } },
        prepareArticlesForClient: async articles => articles
    });
    const request = () => routes.get('/api/data/state-cards')(
        { body: { filterType: 'board', filterValue: 'research', links: [article.link] } },
        { json: value => assert.deepEqual(value, { articles: [article] }) });
    await assert.rejects(request(), failure);
    await request();
    await request();
    assert.equal(reads, 2);

    revision = 2;
    const rejected = assert.rejects(request(), failure);
    await started.promise;
    revision = 3;
    await request();
    pending.reject(failure);
    await rejected;
    await request();
    assert.equal(reads, 4);
});
