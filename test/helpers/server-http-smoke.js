import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { createApplication } from '../../src/app.js';

const feedUrl = 'https://refactor.example/feed.xml';
const articleUrl = 'https://refactor.example/article-one';
const verificationUrl = 'https://verify-fixture.test/article';
const feed = { url: feedUrl, title: 'Fixture feed', category: 'World', fetchMethods: ['direct'] };
const article = { link: articleUrl, title: 'Fixture article', feedUrl, feedTitle: 'Fixture feed', feedCategory: 'World', pubDate: new Date().toISOString(), content: 'Fixture excerpt' };
const snapshot = Object.fromEntries(Object.entries({
    feeds: [feed], articles: [article], smartSources: [{url:feedUrl,title:'Fixture feed',category:'news_world',region:'foreign',enabled:true}],
    smartClusters: [{ ...article, link: 'https://refactor.example/smart', smartCategory: 'news_world', clusterId: 'fixture-cluster', relatedArticles: [] }],
    smartRawArticles: [{ ...article, link: 'https://refactor.example/raw', title: 'Saved raw Smart article' }],
    savedStates: ['https://refactor.example/raw'], readStates: [], boardStates: [], hiddenStates: [],
    userPreferences: { clusteringModel: 'gemini-3.5-flash-lite' }, blockedArticleKeywords: []
}).map(([key, value]) => [key, JSON.stringify(value)]));
await fs.writeFile('database.json', JSON.stringify(snapshot));
if (process.argv.includes('--feed-warmup-timeout')) {
    const { createSqliteDatabaseStore } = await import('../../src/database/sqlite/store.js');
    const databaseStore = createSqliteDatabaseStore();
    const db = databaseStore.env.RSS_DATA;
    const getMany = db.getMany;
    const prewarm = Promise.withResolvers();
    let prewarmStarted = false;
    db.getMany = (keys, options) => {
        if (!options?.feedView) return getMany(keys, options);
        prewarmStarted = true;
        return prewarm.promise;
    };
    const setTimer = globalThis.setTimeout, clearTimer = globalThis.clearTimeout;
    let deadline, deadlineCleared = false;
    globalThis.setTimeout = (callback, ms, ...args) => {
        if (ms !== 15_000) return setTimer(callback, ms, ...args);
        deadline = setTimer(callback, 10, ...args);
        return deadline;
    };
    globalThis.clearTimeout = timer => {
        if (deadline && timer === deadline) deadlineCleared = true;
        clearTimer(timer);
    };
    const application = await createApplication({ databaseStore, sessionDataDir: 'database_state', warmFeedViews: true });
    globalThis.setTimeout = setTimer;
    globalThis.clearTimeout = clearTimer;
    assert.ok(prewarmStarted && deadlineCleared);
    const server = application.app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    prewarm.reject(Error('Late fixture warmup failure'));
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => server.close(resolve));
    await databaseStore.close();
    console.log('FEED_WARMUP_TIMEOUT_OK');
    process.exit(0);
}
const realFetch = globalThis.fetch;
let publisherRequests = 0;
globalThis.fetch = async (url, options) => {
    const target = String(url);
    if (target.startsWith('https://rss-proxy.k1d.workers.dev/') && new URL(target).searchParams.get('url')?.startsWith(verificationUrl)) {
        return new Response('<title>Just a moment...</title><form id="cf-chl-fixture"></form>', { status: 403 });
    }
    if (target === feedUrl) return new Response(`<?xml version="1.0"?><rss version="2.0"><channel><title>Fixture feed</title><item><title>Fixture article refreshed</title><link>${articleUrl}</link><description>Fixture feed excerpt</description><pubDate>${new Date().toUTCString()}</pubDate></item></channel></rss>`);
    if (target.startsWith('https://refactor.example/')) {
        publisherRequests++;
        return new Response('<html><head><title>Fixture article</title></head><body><article><h1>Fixture article</h1><p>' + 'This is a substantive article paragraph used to exercise the complete reader pipeline and persistence. '.repeat(12) + '</p></article></body></html>');
    }
    throw new Error('Unexpected external request in isolated smoke test: ' + target);
};
const remoteViewSmoke = process.argv.includes('--remote-view');
if (remoteViewSmoke) process.env.RSS_REMOTE_VIEW_X11VNC = fileURLToPath(new URL('./fake-x11vnc.js', import.meta.url));
if (process.argv.includes('--corrupt-revocations')) {
    await fs.mkdir('database_state', { recursive: true });
    await fs.writeFile('database_state/.session-revocations.json', '{bad');
}
const application = await createApplication({
    sessionDataDir: 'database_state',
    openVerificationTab: async ({ url }) => {
        assert.equal(url, verificationUrl);
        return { check: async () => false, close: async () => {} };
    }
});
await application.presentation.startStoriesRanking();
const server = application.app.listen(0, '127.0.0.1');
server.on('upgrade', application.remoteViewUpgrade);
await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
const base = 'http://127.0.0.1:' + server.address().port;
let cookie;
async function request(endpoint, { method = 'GET', body, authenticated = true, headers = {} } = {}) {
    const response = await realFetch(base + endpoint, {
        method, headers: { ...(authenticated && cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined
    });
    const text = await response.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: response.status, data, headers: response.headers };
}
if (process.argv.includes('--auth-disabled')) {
    for (const password of ['', 'fixture-password']) {
        const login = await request('/api/login', { method: 'POST', body: { password } });
        assert.equal(login.status, 503);
        assert.deepEqual(login.data, { code: 'LOGIN_DISABLED' });
        assert.deepEqual(login.headers.getSetCookie(), []);
    }
    assert.deepEqual((await request('/api/session', { headers: { Cookie: 'auth=true' } })).data,
        { authenticated: false, legacy: false });
    assert.equal((await request('/api/data', { headers: { Cookie: 'auth=true' } })).status, 401);
    console.log('AUTH_DISABLED_SMOKE_OK');
    process.exit(0);
}
if (process.argv.includes('--legacy-enabled')) {
    assert.deepEqual((await request('/api/session', { headers: { Cookie: 'auth=true' } })).data,
        { authenticated: true, legacy: true });
    assert.equal((await request('/api/login', { method: 'POST', body: { password: 'fixture-password' } })).status, 200);
    const entries = await fs.readdir('database_state');
    assert.ok(entries.some(name => /^\.session-revocations\.corrupt-\d+\.json$/.test(name)));
    console.log('LEGACY_ENABLED_SMOKE_OK');
    process.exit(0);
}
try {
    assert.equal((await request('/health')).data.status, 'ok');
    assert.equal((await request('/api/data', { authenticated: false })).status, 401);
    assert.equal((await request('/api/data', { headers: { Cookie: 'auth=true' } })).status, 401);
    const login = await request('/api/login', { method: 'POST', body: { password: 'fixture-password' } });
    assert.equal(login.status, 200);
    cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    const oversized = await request('/api/board-cache/folder', {method:'POST',body:{article:{link:articleUrl,content:'x'.repeat(110000)},folder:'cache'}});
    assert.equal(oversized.status,413);
    assert.match(oversized.headers.get('content-type'),/application\/json/);
    assert.match(oversized.data.error,/too large/);
    const folderSave = await request('/api/board-cache/folder',{method:'POST',body:{article,folder:'reading'}});
    assert.equal(folderSave.status,200);
    assert.ok(folderSave.data.boardStates.includes(articleUrl));
    assert.equal(folderSave.data.userPreferences.boardFolderMappings[articleUrl],'reading');
    await request('/api/user-preferences', { method: 'POST', body: { key: 'boardFolderMappings', value: {} } });
    await request('/api/user-preferences', { method: 'POST', body: { key: 'voz_last_read_post_fixture', value: { postId: '10' } } });
    const preservedFolder = await request('/api/board-cache/folder', {method:'POST', body:{article,folder:'reading'}});
    assert.equal(preservedFolder.data.userPreferences.boardFolderMappings[articleUrl], 'reading');
    assert.equal(preservedFolder.data.userPreferences.voz_last_read_post_fixture.postId, '10');
    await request('/api/board-cache/folder',{method:'POST',body:{article,folder:null}});

    assert.equal((await request('/api/login', { method: 'POST', body: { password: 'wrong' }, authenticated: false })).status, 401);
    assert.equal((await request('/api/data')).data.articles.length, 1);
    const saved = await request('/api/data?filterType=saved');
    assert.equal(saved.data.articles[0].title, 'Saved raw Smart article');
    assert.equal((await request('/api/data?filterType=smart')).data.articles.length, 2);
    assert.equal((await request('/api/smart-status')).status, 200);
    assert.equal((await request('/api/smart-settings')).status, 200);
    assert.equal((await request('/api/smart-sources')).status, 200);
    const readerPath = '/api/article-content?url=' + encodeURIComponent(articleUrl) + '&feedUrl=' + encodeURIComponent(feedUrl);
    const first = await request(readerPath);
    assert.equal(first.status, 200);
    assert.equal(first.data.fetchStrategy, 'direct');
    assert.match(first.data.content, /substantive article paragraph/);
    assert.equal(publisherRequests, 1);
    // The fresh response can finish before its deferred cache write. Wait
    // through the cache owner before asserting a persisted HTTP cache hit.
    const persisted = await application.cache.getCachedArticle(articleUrl);
    assert.match(persisted?.content || '', /substantive article paragraph/);
    const second = await request(readerPath);
    assert.equal(second.data.cached, true);
    assert.equal(publisherRequests, 1, 'second request must use the same cache owner');
    assert.equal(application.progress.activeForegroundRequests, 0);
    assert.equal((await request('/api/article-content')).status, 400);
    assert.equal((await request('/api/board-cache', { authenticated: false })).status, 401);
    assert.deepEqual((await request('/api/board-cache')).data.rules, []);
    const ruleSave = await request('/api/board-cache/rules', { method: 'PUT', body: { rules: [{ keywords: ['whole phrase'], source: feedUrl, enabled: false }] } });
    assert.equal(ruleSave.status, 200);
    assert.deepEqual(ruleSave.data.rules[0].keywords, ['whole phrase']);
    assert.equal((await request('/api/board-cache/rules', { method: 'PUT', body: { rules: [{ keywords: [] }] } })).status, 400);
    assert.equal((await request('/api/board-cache/active', { method: 'POST', body: { url: articleUrl, active: false } })).status, 400);
    assert.equal((await request('/api/board-cache/folder', { method: 'POST', body: { article, folder: 'Research / notes' } })).status, 200);
    assert.equal((await request('/api/data?filterType=board&filterValue=Research%20%2F%20notes')).data.articles[0].link, articleUrl);
    assert.equal((await request('/api/board-cache/folder', { method: 'POST', body: { article, folder: null } })).status, 200);

    assert.equal((await request('/api/content-filter-settings', { method: 'POST', body: { keywords: ['fixture'] } })).data.ok, true);
    assert.deepEqual((await request('/api/content-filter-settings')).data.keywords, ['fixture']);
    assert.ok((await request('/api/content-filter-preview', { method: 'POST', body: { keywords: ['fixture'] } })).data.overallTotal >= 1);
    const refreshed = await request('/api/sync', { method: 'POST', body: { feedUrl, requestId: 'smoke-sync' } });
    assert.equal(refreshed.data.success, true);
    assert.deepEqual(refreshed.data.logs, []);
    assert.equal((await request('/api/sync-progress?id=smoke-sync')).data.done, true);
    assert.equal((await request('/api/sync-toggle', { method: 'POST' })).data.paused, true);
    assert.equal((await request('/api/sync-status')).data.paused, true);
    assert.equal((await request('/health')).data.syncPaused, true, 'health and routes share the sync owner');
    assert.equal((await request('/api/user-preferences', { method: 'POST', body: { key: 'smokePreference', value: 'persisted' } })).data.success, true);
    // Unavailable publishers remain ordinary history records: no early removal
    // and no extension beyond Recently Read's existing publication-date window.
    const retained = { ...article, link: 'https://refactor.example/deleted-recent', title: 'Original deleted headline', pubDate: new Date(Date.now() - 2 * 86400000).toISOString(), smartCategory: 'news_world' };
    const expired = { ...retained, link: 'https://refactor.example/deleted-expired', pubDate: new Date(Date.now() - 8 * 86400000).toISOString() };
    await application.database.env.RSS_DATA.putMany({
        smartRawArticles: JSON.stringify([retained, expired]),
        smartClusters: JSON.stringify([{ ...retained, clusterId: 'deleted-cluster', relatedArticles: [] }]),
        readStates: JSON.stringify([retained.link, expired.link]),
        unavailableSourceUrls: JSON.stringify([retained.link, expired.link]),
        blockedArticleKeywords: JSON.stringify(['never-match-retention-fixture-unique-token'])
    });
    const history = (await request('/api/data?filterType=recent')).data;
    assert.equal(history.articles.find(item => item.link === retained.link)?.title, retained.title);
    assert.equal(history.articles.some(item => item.link === expired.link), false);
    await application.presentation.refreshStoriesRanking();
    const smartWithDeleted = (await request('/api/data?filterType=smart&filterValue=news_world')).data;
    const unavailable = [...smartWithDeleted.articles.flatMap(article => [article, ...(article.relatedArticles || [])]), ...(smartWithDeleted.topStories || [])].find(item => item.link === retained.link);
    assert.ok(unavailable, 'unavailable source must remain in its normal cluster');
    assert.equal(unavailable.sourceDeleted, true);
    assert.equal(unavailable.title, retained.title);
    assert.deepEqual(history.readStates, [retained.link, expired.link]);
    const persistedArticles = await application.database.env.RSS_DATA.get('articles',{type:'json'});
    const states = (await request('/api/user-states')).data;
    assert.equal(states.userPreferences.smokePreference, 'persisted');
    assert.ok(persistedArticles.some(item => item.title === 'Fixture article refreshed'));
    assert.equal((await request('/api/article-pdf', { method: 'POST', body: { url: articleUrl }, authenticated: false })).status, 401);
    assert.equal((await request('/api/article-pdf', { method: 'POST', body: { url: 'file:///etc/passwd' } })).status, 400);
    assert.equal((await request('/api/article-pdf/unknown')).status, 404);
    if (process.env.PDF_SMOKE === '1') {
        const started = await request('/api/article-pdf', { method: 'POST', body: { url: articleUrl, title: 'Complete fixture PDF', feedUrl } });
        assert.equal(started.status, 202);
        await application.pdf.whenIdle();
        const status = await request('/api/article-pdf/' + started.data.id);
        assert.equal(status.data.status, 'ready', status.data.error);
        const file = await realFetch(base + status.data.downloadUrl, { headers: { Cookie: cookie } });
        assert.equal(file.status, 200);
        assert.match(file.headers.get('content-disposition'), /attachment/);
        assert.equal(Buffer.from(await file.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
        assert.equal((await request('/api/article-pdf', { method: 'POST', body: { url: articleUrl } })).data.status, 'ready');
        console.log('PDF_HTTP_SMOKE_OK');
    }
    if (remoteViewSmoke) {
        const articleQuery = new URLSearchParams({ url: verificationUrl, strategy: 'cloudflare', requestId: 'smoke-verification', interactive: '1' });
        const failed = await request('/api/article-content?' + articleQuery);
        assert.match(failed.data.error, /verification/);
        assert.equal(failed.data.publisherVerification.origin, 'https://verify-fixture.test');
        assert.equal(failed.data.publisherVerification.remoteEligible, true);
        const blocked = (await request('/api/article-content-progress?id=smoke-verification')).data;
        assert.equal(blocked.done, true);
        assert.equal(blocked.failed, true);
        assert.equal(blocked.requiresHumanVerification, undefined);
        const issue = () => request('/api/remote-view/ticket', {
            method: 'POST', headers: { Origin: base }, body: { requestId: 'smoke-verification', url: verificationUrl }
        });
        const ticket = await issue();
        assert.equal(ticket.status, 200);
        const connect = ({ wsPath, ticket }) => new WebSocket(`${base.replace('http:', 'ws:')}${wsPath}?ticket=${ticket}`, ['binary'], {
            origin: base, headers: { Cookie: cookie }
        });
        const ws = connect(ticket.data);
        const [banner] = await once(ws, 'message');
        assert.equal(banner.toString(), 'RFB 003.008\n');
        const closed = once(ws, 'close');
        const unused = await issue();
        assert.equal(unused.status, 200);

        const events = await realFetch(`${base}/api/events`, { headers: { Cookie: cookie } });
        assert.equal(events.status, 200);
        const eventReader = events.body.getReader();
        let ready = '';
        while (!ready.includes('event: ready')) {
            const { done, value } = await eventReader.read();
            assert.equal(done, false);
            ready += Buffer.from(value).toString();
        }
        assert.equal((await request('/api/logout', { method: 'POST', headers: { Origin: base } })).status, 200);
        await closed;
        assert.equal((await eventReader.read()).done, true);
        const [rejected] = await once(connect(unused.data), 'error');
        assert.match(rejected.message, /Unexpected server response: 401/);
        assert.deepEqual((await request('/api/session')).data, { authenticated: false, legacy: false });
        const state = JSON.parse(await fs.readFile('database_state/.session-revocations.json', 'utf8'));
        assert.equal(Object.keys(state.revoked).length, 1);
        console.log('REMOTE_VIEW_SMOKE_OK: login, ticket, WebSocket, RFB banner, logout, revoked reconnect rejected');
    }
    console.log('HTTP_SMOKE_OK: auth, feed/Smart data, saved raw Smart articles, reader, shared cache, filters, worker RSS sync, progress, shared pause state, persistence');
} finally {
    await application.closeRemoteViews('Test complete', { force: true });
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
}
// The original parser-worker lifetime is process-owned; close this isolated host.
process.exit(0);
