import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { registerSettingsRoutes } from '../src/routes/settings-routes.js';
import { createSqliteDatabaseStore } from '../src/database/sqlite/store.js';
import { addMemoryUpdates } from './helpers/memory-updates.js';

async function sqliteStates(t, state) {
    const root = await fs.mkdtemp('/tmp/rss-state-sync-');
    const store = createSqliteDatabaseStore({ root });
    t.after(async () => { await store.close(); await fs.rm(root, { recursive: true, force: true }); });
    await fs.writeFile(path.join(root, 'database.json'), JSON.stringify(Object.fromEntries(
        Object.entries({ feeds: [], articles: [], ...state }).map(([key, value]) => [key, JSON.stringify(value)])
    )));
    return store.env;
}

function loadClientModule(context, path) {
    vm.runInContext(readFileSync(new URL(`../public/js/${path}.js`, import.meta.url), 'utf8'), context);
}

function readingState(fetch = async () => ({ ok: true }), context = vm.createContext({ URL })) {
    context.fetch = fetch;
    loadClientModule(context, 'feeds/reading-state');
    loadClientModule(context, 'article/navigation');
    return vm.runInContext('Object.assign(ReaderArticleNavigation.create(), ReaderFeedsReadingState.create())', context);
}

test('two devices retain concurrent read writes and receive VOZ positions and removals', async () => {
    const handlers = {};
    const state = { userPreferences: { voz_last_read_post_123456: '{"index":"42","absId":"789"}' }, readStates: [], savedStates: ['https://example.com/saved'] };
    registerSettingsRoutes({
        app: { get: (url, ...args) => handlers[url] = args.at(-1), post: (url, ...args) => handlers[url] = args.at(-1) },
        env: { RSS_DATA: addMemoryUpdates({
            get: async key => structuredClone(state[key]),
            putMany: async writes => {
                await new Promise(resolve => setTimeout(resolve, 5));
                for (const [key, value] of Object.entries(writes)) state[key] = JSON.parse(value);
            }
        }, state) },
        normalizeClusteringModel: value => value
    });
    const response = () => ({ setHeader() {}, status() { return this; }, send() {}, json(value) { this.data = value; } });
    await Promise.all(['a', 'b'].map(id => handlers['/api/toggle']({ body: { link: `https://example.com/${id}`, list: 'readStates', forceAdd: true } }, response())));
    let res = response();
    await handlers['/api/user-states']({}, res);
    assert.equal(res.data.readStates.length, 2);
    assert.equal(res.data.userPreferences.voz_last_read_post_123456, state.userPreferences.voz_last_read_post_123456);
    assert.deepEqual(res.data.savedStates, state.savedStates);
    await handlers['/api/toggle-batch']({ body: { links: ['https://example.com/a/'], list: 'readStates', forceRemove: true } }, response());
    res = response();
    await handlers['/api/user-states']({}, res);
    assert.deepEqual(res.data.readStates, ['https://example.com/b']);
});

test('a VOZ preference acknowledgement preserves progress recorded while its body is pending', async () => {
    const older = '{"index":"85","absId":"1005","page":5}';
    const newer = '{"index":"127","absId":"1007","page":7}';
    const key = 'voz_last_read_post_123456';
    const storage = new Map();
    const body = Promise.withResolvers(), reading = Promise.withResolvers();
    const context = vm.createContext({
        localStorage: { setItem: (key, value) => storage.set(key, value) },
        setTimeout: () => 0,
        clearTimeout() {},
        fetch: async () => ({ ok: true, json() { reading.resolve(); return body.promise; } })
    });
    loadClientModule(context, 'app/persistence');
    const app = vm.runInContext('ReaderAppPersistence.create()', context);
    app.syncUserPreferenceDebounced(key, older);
    const flush = app.flushUserPreferences();
    await reading.promise;
    app.syncUserPreferenceDebounced(key, newer);
    body.resolve({ value: older });
    await flush;
    assert.equal(app.pendingPreferences[key], newer);
    assert.equal(app.userPreferences[key], newer);
    assert.equal(storage.get(key), newer);
});

test('decoded cards mark the publisher URL and can clear both read aliases', async () => {
    const calls = [];
    const app = readingState(async (url, { body }) => { calls.push([url, JSON.parse(body)]); return { ok: true }; });
    const article = { link: 'https://example.com/story', originalLink: 'https://news.google.com/articles/example', feedUrl: 'https://example.com/feed' };
    app.readStates.add(article.originalLink);
    app.articles = [article];
    app.prefetchNextAfter = () => {};
    app.unreadCounts = { total: 0, feeds: {}, categories: {} };

    assert.equal(app.hasArticleState('readStates', article), true);
    await app.markAsReadExplicit(article);
    assert.deepEqual(calls[0], ['/api/toggle', { link: article.link, list: 'readStates', forceAdd: true }]);
    assert.equal(app.unreadCounts.total, 0);
    await app.toggleState('readStates', article);
    assert.deepEqual(calls[1], ['/api/toggle-batch', { links: [article.originalLink, article.link], list: 'readStates', forceRemove: true }]);
    assert.equal(app.hasArticleState('readStates', article), false);
    assert.equal(app.unreadCounts.total, 1);
});

test('batch state updates preserve existing entries above the legacy cap after repair', async t => {
    const handlers = {};
    const originalLink = 'https://news.google.com/read/example';
    const destination = 'https://example.com/decoded';
    const original = [originalLink, destination, ...Array.from({ length: 2000 }, (_, i) => `https://example.com/${i}`)];
    const env = await sqliteStates(t, { readStates: original, googleNewsUrlCache: { [originalLink]: { resolvedUrl: destination } } });
    registerSettingsRoutes({
        app: { get() {}, post: (url, ...args) => handlers[url] = args.at(-1) },
        env
    });
    const res = { status() { return this; }, send() {} };
    await handlers['/api/toggle-batch']({ body: { links: [original.at(-1)], list: 'readStates', forceRemove: true } }, res);
    assert.deepEqual(await env.RSS_DATA.get('readStates', { type: 'json' }), original.slice(0, -1));
});

test('single and batch state updates cap distinct identities and keep both aliases', async t => {
    const handlers = {};
    const originalLink = 'https://news.google.com/read/example';
    const destination = 'https://example.com/decoded';
    const legacy = Array.from({ length: 2500 }, (_, i) => 'https://example.com/' + i);
    const env = await sqliteStates(t, {
        hiddenStates: [...legacy, originalLink, destination],
        googleNewsUrlCache: { [originalLink]: { resolvedUrl: destination } }
    });
    registerSettingsRoutes({
        app: { get() {}, post: (url, ...args) => handlers[url] = args.at(-1) },
        env
    });
    const res = { status() { return this; }, send() {} };
    const single = 'https://example.com/new';
    await handlers['/api/toggle']({ body: { link: single, list: 'hiddenStates', forceAdd: true } }, res);
    assert.deepEqual(await env.RSS_DATA.get('hiddenStates', { type: 'json' }), [...legacy.slice(-1998), originalLink, destination, single]);
    const batch = ['https://example.com/batch1', 'https://example.com/batch2'];
    await handlers['/api/toggle-batch']({ body: { links: batch, list: 'hiddenStates', forceAdd: true } }, res);
    assert.deepEqual(await env.RSS_DATA.get('hiddenStates', { type: 'json' }), [...legacy.slice(-1996), originalLink, destination, single, ...batch]);
});

test('hidden badge counts normalized aliases once and keeps unmatched entries', () => {
    const app = readingState();
    const originalLink = 'https://news.google.com/read/example';
    const link = 'https://example.com/decoded';
    app.hiddenStateAliases = { [originalLink]: link };
    app.hiddenStates = [originalLink + '/', link, link + '/', 'https://example.com/elsewhere', 'https://example.com/elsewhere/'];
    assert.equal(app.hiddenArticleCount(), 2);
});

test('hidden badge never reads articles even when a Google News wrapper has no alias', () => {
    const app = readingState();
    const originalLink = 'https://news.google.com/rss/articles/example';
    const destination = 'https://example.com/hidden';
    for (const key of ['articles', 'overlayArticle']) {
        Object.defineProperty(app, key, { get() { assert.fail(`Badge accessed ${key}`); } });
    }
    app.hiddenStates = [destination, destination + '/#fragment', 'https://example.com/other'];
    assert.equal(app.hiddenArticleCount(), 2);
    app.hiddenStates.push(originalLink);
    assert.equal(app.hiddenArticleCount(), 3);
    app.hiddenStateAliases = { [originalLink]: destination };
    assert.equal(app.hiddenArticleCount(), 2);
    app.hiddenStates.push('https://news.google.com/rss/articles/undecoded');
    assert.equal(app.hiddenArticleCount(), 3);
});

test('hiding a decoded article records its normalized alias and counts one identity', async () => {
    const app = readingState();
    const link = 'https://example.com/story';
    const wrapper = 'https://news.google.com/read/story';
    app.articles = [];
    await app.toggleState('hiddenStates', { link: link + '/#part', originalLink: wrapper + '/' });
    assert.equal(app.hiddenStateAliases[wrapper], link);
    assert.equal(app.hiddenArticleCount(), 1);

    app.hiddenStates.push(wrapper);
    assert.equal(app.hiddenArticleCount(), 1);
});

test('unhiding clears the alias when neither link remains hidden', async () => {
    const app = readingState();
    const article = { link: 'https://example.com/story', originalLink: 'https://news.google.com/read/story' };
    app.articles = [];
    app.hiddenStates = [article.originalLink, article.link];
    app.hiddenStateAliases = { [article.originalLink]: article.link };

    await app.toggleState('hiddenStates', { link: article.originalLink });
    assert.equal(app.hiddenStateAliases[article.originalLink], article.link);
    assert.equal(app.hiddenArticleCount(), 1);

    await app.toggleState('hiddenStates', article);
    assert.equal(Object.hasOwn(app.hiddenStateAliases, article.originalLink), false);
    assert.equal(app.hiddenArticleCount(), 0);
});

test('server state refresh merges local and server aliases and prunes unhidden pairs', async () => {
    const local = { link: 'https://example.com/local', originalLink: 'https://news.google.com/read/local' };
    const server = { link: 'https://example.com/server', originalLink: 'https://news.google.com/read/server' };
    const removed = { link: 'https://example.com/removed', originalLink: 'https://news.google.com/read/removed' };
    const snapshot = {
        hiddenStates: [local.link, local.originalLink + '/', server.link, server.originalLink],
        hiddenStateAliases: { [server.originalLink]: server.link }
    };
    const app = readingState(async () => ({ ok: true, json: async () => snapshot }));
    app.isLoggedIn = true;
    app.articles = [];
    app.flushUserPreferences = async () => {};
    await app.toggleState('hiddenStates', local);
    await app.toggleState('hiddenStates', removed);

    await app.syncUserStatesInBackground();
    assert.deepEqual({ ...app.hiddenStateAliases }, { [local.originalLink]: local.link, [server.originalLink]: server.link });
    assert.equal(app.hiddenArticleCount(), 2);

    snapshot.hiddenStates = [local.link];
    snapshot.hiddenStateAliases = {};
    await app.syncUserStatesInBackground();
    assert.deepEqual({ ...app.hiddenStateAliases }, { [local.originalLink]: local.link });
    assert.equal(app.hiddenArticleCount(), 1);
});

async function restoreStartupStateWithPendingHide({ versioned = true } = {}) {
    const local = { link: 'https://example.com/local', originalLink: 'https://news.google.com/read/local' };
    const server = { link: 'https://example.com/server', originalLink: 'https://news.google.com/read/server' };
    const storage = new Map();
    const context = vm.createContext({
        document: { cookie: 'auth=true', getElementById: () => null, addEventListener() {} },
        window: { addEventListener() {} },
        sessionStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
        localStorage: { getItem: () => null, setItem() {} },
        setTimeout() {}, setInterval() {}
    });
    const snapshot = {
        hiddenStates: [local.originalLink, server.originalLink, server.link],
        hiddenStateAliases: { [server.originalLink]: server.link }
    };
    const fetch = async url => {
        if (url === '/api/session') return { ok: true, json: async () => ({ authenticated: true, legacy: false }) };
        if (url === '/api/user-states') return { ok: true, json: async () => snapshot };
        return { ok: false };
    };
    const app = readingState(fetch, context);
    vm.runInContext(readFileSync(new URL('../public/js/vietnamese-text.cjs', import.meta.url), 'utf8'), context);
    for (const path of ['app/persistence', 'app/bootstrap', 'feeds/page-session']) loadClientModule(context, path);
    Object.assign(app, vm.runInContext('ReaderAppPersistence.create()', context), {
        isLoggedIn: true, articles: [server], selectedFilterType: 'smart', selectedFilterValue: 'news_global',
        articleKeywordMatchingVersion: versioned ? vm.runInContext('ReaderVietnameseText.version', context) : undefined
    });
    await app.toggleState('hiddenStates', local);
    const savedState = JSON.parse(storage.get('rssAppState'));
    assert.equal(savedState.hiddenStateAliases[local.originalLink], local.link);

    let fetchDataCalls = 0;
    const restored = vm.runInContext('Object.assign(ReaderFeedsReadingState.create(), ReaderAppBootstrap.create())', context);
    Object.assign(restored, {
        articles: [], categories: [], $watch() {}, $nextTick() {}, installTooltipDismissListeners() {}, loadCacheState() {},
        fetchContentFilterSettings() {}, fetchSmartSettings() {}, fetchSmartSources() {}, startServerEvents() {},
        fetchSyncStatus() {}, fetchGeminiDebugStats() {}, getFilterFromHash: () => ({ type: 'smart', value: 'news_global' }),
        fetchData() { fetchDataCalls++; }
    });
    await restored.initApp();
    return { restored, local, server, savedState, fetchDataCalls };
}

test('startup restores persisted aliases alongside the server snapshot and pending hide writes', async () => {
    const { restored, local, server, fetchDataCalls } = await restoreStartupStateWithPendingHide();
    assert.equal(fetchDataCalls, 0);
    assert.deepEqual(Array.from(restored.articles, article => article.link), [server.link]);
    assert.deepEqual({ ...restored.hiddenStateAliases }, { [local.originalLink]: local.link, [server.originalLink]: server.link });
    assert.equal(restored.hiddenStates.includes(local.link), true);
    assert.equal(restored.hiddenArticleCount(), 2);
});

test('startup with an unversioned cache fetches cards and restores pending hides and aliases', async () => {
    const { restored, local, server, savedState, fetchDataCalls } = await restoreStartupStateWithPendingHide({ versioned: false });
    assert.equal(Object.hasOwn(savedState, 'keywordMatchingVersion'), false);
    assert.equal(fetchDataCalls, 1);
    assert.equal(restored.articles.length, 0);
    assert.equal(restored.hiddenStates.includes(local.link), true);
    assert.deepEqual(structuredClone(restored.pendingStateMutations), savedState.pendingStateMutations);
    assert.deepEqual({ ...restored.hiddenStateAliases }, { [local.originalLink]: local.link, [server.originalLink]: server.link });
});

test('hidden state events keep a pair until its last hidden link is removed', () => {
    const article = { link: 'https://example.com/story', originalLink: 'https://news.google.com/read/story' };
    const listeners = new Map();
    const context = vm.createContext({ document: { hidden: false }, EventSource: class {
        addEventListener(name, listener) { listeners.set(name, listener); }
    } });
    const app = readingState(undefined, context);
    loadClientModule(context, 'app/server-events');
    Object.assign(app, vm.runInContext('ReaderAppServerEvents.create()', context), { isLoggedIn: true });
    app.hiddenStates = [article.originalLink, article.link];
    app.hiddenStateAliases = { [article.originalLink]: article.link };
    app.startServerEvents();

    const remove = link => listeners.get('user-state-changed')({ data: JSON.stringify({
        kind: 'toggle', list: 'hiddenStates', changes: [{ link, present: false }]
    }) });
    remove(article.originalLink);
    assert.equal(app.hiddenStateAliases[article.originalLink], article.link);
    remove(article.link);
    assert.deepEqual({ ...app.hiddenStateAliases }, {});
});

test('hidden badge includes each repaired identity once even when its article is off-page', async () => {
    const handlers = {};
    const originalLink = 'https://news.google.com/read/offPage';
    const destination = 'https://example.com/hidden';
    const values = {
        hiddenStates: [originalLink + '/', destination, 'https://example.com/unrelated'],
        googleNewsUrlCache: { [originalLink]: { resolvedUrl: destination, source: 'offline' } }
    };
    registerSettingsRoutes({
        app: { get: (url, ...args) => handlers[url] = args.at(-1), post() {} },
        env: { RSS_DATA: { get: async key => values[key] } }
    });
    const app = readingState(async url => {
        const res = { setHeader() {}, json(data) { this.data = data; } };
        await handlers[url]({}, res);
        return { ok: true, json: async () => res.data };
    });
    app.isLoggedIn = true;
    app.articles = [];
    app.flushUserPreferences = async () => {};
    await app.syncUserStatesInBackground();
    assert.deepEqual({ ...app.hiddenStateAliases }, { [originalLink]: destination });
    assert.equal(app.hiddenArticleCount(), 2);
    app.hiddenStates = [originalLink];
    assert.equal(app.hiddenArticleCount(), 1);
});

test('alternating read and unread restores all feed counters and skips hidden aliases', async () => {
    const app = readingState();
    const article = { link: 'https://example.com/story', originalLink: 'https://news.google.com/read/story',
        feedUrl: 'https://example.com/feed', feedCategory: 'News' };
    app.articles = [article];
    app.prefetchNextAfter = () => {};
    const visible = { total: 3, feeds: { [article.feedUrl]: 2 }, categories: { News: 3 } };
    const read = { total: 2, feeds: { [article.feedUrl]: 1 }, categories: { News: 2 } };
    app.unreadCounts = structuredClone(visible);
    await app.toggleState('readStates', article.link);
    assert.deepEqual(app.unreadCounts, read);
    await app.toggleState('readStates', article);
    assert.deepEqual(app.unreadCounts, visible);

    app.hiddenStates = [article.originalLink];
    app.unreadCounts = structuredClone(read);
    await app.toggleState('readStates', article);
    await app.toggleState('readStates', article);
    assert.deepEqual(app.unreadCounts, read);
});

test('marking an unlisted story read or unread leaves feed counters alone', async () => {
    const app = readingState();
    app.articles = [];
    app.prefetchNextAfter = () => {};
    app.unreadCounts = { total: 0, feeds: {}, categories: {} };
    const article = { link: 'https://example.com/story', originalLink: 'https://news.google.com/read/story', feedUrl: 'https://example.com/feed' };
    await app.markAsReadExplicit(article);
    assert.equal(app.hasArticleState('readStates', article), true);
    await app.toggleState('readStates', article);
    assert.equal(app.hasArticleState('readStates', article), false);
    assert.deepEqual(app.unreadCounts, { total: 0, feeds: {}, categories: {} });
});

test('a saved article pushed by another device patches the open list with a targeted card request', async () => {
    const calls = [], listeners = new Map();
    const context = vm.createContext({ document: { hidden: true }, EventSource: class {
        addEventListener(name, listener) { listeners.set(name, listener); }
    } });
    const added = { link: 'https://example.com/new', title: 'New saved article' };
    const older = { link: 'https://example.com/old', title: 'Previous saved article' };
    const app = readingState(async (url, options) => {
        calls.push([url, JSON.parse(options.body)]);
        return { ok: true, json: async () => ({ articles: [added] }) };
    }, context);
    loadClientModule(context, 'app/server-events');
    Object.assign(app, vm.runInContext('ReaderAppServerEvents.create()', context), {
        articles: [older], savedStates: [older.link], selectedFilterType: 'saved', currentPage: 1,
        isLoggedIn: true, fetchData: () => assert.fail('peer action must not reload the feed')
    });
    const add = app.addStateCards;
    let reconciliation;
    app.addStateCards = (...args) => { reconciliation = add.apply(app, args); return reconciliation; };
    app.startServerEvents();
    listeners.get('user-state-changed')({ data: JSON.stringify({
        kind: 'toggle', list: 'savedStates', changes: [{ link: added.link, present: true }]
    }) });
    assert.deepEqual(Array.from(app.savedStates), [older.link, added.link]);
    await reconciliation;
    assert.deepEqual(Array.from(app.articles), [added, older]);
    assert.deepEqual(calls, [['/api/data/state-cards', { filterType: 'saved', links: [added.link] }]]);
});

test('a failed optimistic save remains visible and the pending intent can be retried', async () => {
    let fail = true;
    const app = readingState(async () => ({ ok: !fail }));
    const item = { link: 'https://example.com/save' };
    app.articles = [item];
    await app.toggleState('savedStates', item);
    await app.flushPendingStateMutations();
    assert.equal(app.hasArticleState('savedStates', item), true);
    assert.match(app.stateSaveError, /waiting to sync/);
    assert.equal(Object.keys(app.pendingStateMutations).length, 1);
    fail = false;
    await app.flushPendingStateMutations();
    assert.equal(Object.keys(app.pendingStateMutations).length, 0);
});

test('unread waits for an in-flight read of the same URL with a trailing slash', async () => {
    const requests = [];
    const first = Promise.withResolvers();
    const app = readingState(async (url, options) => {
        requests.push({ url, body: JSON.parse(options.body) });
        return requests.length === 1 ? first.promise : { ok: true };
    });
    const article = { link: 'https://example.com/story/', feedUrl: 'https://example.com/feed' };
    app.articles = [article];
    app.prefetchNextAfter = () => {};
    app.unreadCounts = { total: 1, feeds: {}, categories: {} };
    const mark = app.markAsReadExplicit(article);
    const unmark = app.toggleState('readStates', article);
    assert.equal(app.hasArticleState('readStates', article), false);
    assert.equal(requests.length, 1);
    first.resolve({ ok: true });
    await Promise.all([mark, unmark]);
    assert.deepEqual(requests, [
        { url: '/api/toggle', body: { link: article.link, list: 'readStates', forceAdd: true } },
        { url: '/api/toggle-batch', body: { links: ['https://example.com/story'], list: 'readStates', forceRemove: true } }
    ]);
    assert.equal(app.pendingReadLinks.size + app.pendingUnreadLinks.size, 0);
});

test('undoing a batch counts only cards that are still marked read', async () => {
    const app = readingState(undefined, vm.createContext({ URL, setTimeout, clearTimeout }));
    const a = { link: 'https://example.com/a', feedUrl: 'https://example.com/feed' };
    const b = { link: 'https://example.com/b', feedUrl: a.feedUrl };
    app.articles = [a, b];
    app.unreadCounts = { total: 2, feeds: { [a.feedUrl]: 2 }, categories: { Others: 2 } };
    await app.markAllAsRead();
    await app.toggleState('readStates', a);
    await app.undoMarkAllRead();
    assert.equal(app.unreadCounts.total, 2);
    assert.equal(app.unreadCounts.feeds[a.feedUrl], 2);
    assert.equal(app.readStates.size, 0);
});
