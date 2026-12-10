import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { canonicalIdentity, canonicalUrl, extractThreadSnapshot, reconcilePosts, contentHash, extractLegacyPosts } from '../src/board/thread-model.js';
import { createBoardCache } from '../src/board/cache-service.js';
import { createSqliteDatabaseStore } from '../src/database/sqlite/store.js';
import { renderArchive } from '../src/board/presentation.js';
import { addMemoryBoardLedger } from './helpers/memory-board-ledger.js';
import { addMemoryUpdates } from './helpers/memory-updates.js';
const url = 'https://voz.vn/t/sample.123/';
const id = canonicalIdentity(url);
const post = (post_id, content = 'Original', position = 1, page = 1) => ({ thread_id: id, post_id: String(post_id), author_id: '8', author_name: 'Alice', current_content: `<p>${content}</p>`, created_at: '2026-09-06T00:01:00Z', edited_at: null, current_page: page, current_position: position, current_visible_number: position, permalink: `https://voz.vn/p/${post_id}` });
const snapshot = (page, count, posts) => ({ content: '<p>Thread</p>', title: 'Test thread', threadSnapshot: { complete: true, currentPage: page, pageCount: count, posts } });

async function fixture(t, extra = {}) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'rss-cache-test-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const values = { articles: [], boardStates: [], userPreferences: { boardFolders: ['cache'], boardFolderMappings: {} }, ...extra.values };
    const db = { get: async key => structuredClone(values[key]), put: async (key, value) => { values[key] = JSON.parse(value); }, putMany: async pairs => { for (const [key, value] of Object.entries(pairs)) values[key] = JSON.parse(value); } };
    addMemoryBoardLedger(db, values);
    addMemoryUpdates(db, values);
    let time = Date.parse('2026-09-06T00:00:00Z');
    const service = createBoardCache({ env: { RSS_DATA: db }, directory, now: () => time,
        writeJson: (file, data) => fs.writeFile(file, JSON.stringify(data)), fetchPage: extra.fetchPage || (async () => snapshot(1, 1, [post(10)])), ...extra.options });
    await service.initialize();
    return { service, values, db, advance: ms => { time += ms; } };
}
const membership = { boardStates: [url], userPreferences: { boardFolders: ['cache'], boardFolderMappings: { [url]: 'cache' } } };

test('thread identity ignores slug, page, latest/unread, post anchor and tracking', () => {
    for (const link of ['https://voz.vn/t/renamed.123/page-4#post-77', 'https://voz.vn/t/sample.123/unread', 'https://voz.vn/t/sample.123/latest?utm_source=x']) assert.equal(canonicalIdentity(link), id);
    assert.equal(canonicalIdentity('https://example.com/article?utm_source=x&b=2&a=1#reply'), 'https://example.com/article?a=1&b=2');
    assert.equal(canonicalIdentity('https://forum.test/threads/another-title.432/page-2'), 'forum.test:thread:432');
});

test('permanent IDs survive page/visible-number changes, edit, deletion and restoration', () => {
    const record = { thread_id: id };
    reconcilePosts(record, [post(10), post(30, 'Third', 3)], true, '2026-09-06T01:00:00Z');
    reconcilePosts(record, [post(10), post(30, 'Third', 2, 2)], true, '2026-09-06T02:00:00Z');
    assert.equal(Object.keys(record.posts).length, 2);
    assert.equal(record.posts['30'].versions.length, 1);
    assert.equal(record.posts['30'].current_visible_number, 2);
    reconcilePosts(record, [post(10, 'Edited')], false, '2026-09-06T03:00:00Z');
    assert.equal(record.posts['30'].is_removed, false);
    assert.equal(record.last_successful_sync_at, '2026-09-06T02:00:00Z');
    assert.equal(record.posts['10'].versions[0].content, '<p>Original</p>');
    reconcilePosts(record, [post(10, 'Edited')], true, '2026-09-06T04:00:00Z');
    assert.equal(record.posts['30'].is_removed, true);
    assert.equal(record.posts['30'].last_seen_at, '2026-09-06T02:00:00Z');
    assert.equal(record.posts['30'].removed_at, '2026-09-06T04:00:00Z');
    reconcilePosts(record, [post(10, 'Edited'), post(30, 'Third restored', 3)], true, '2026-09-06T05:00:00Z');
    assert.equal(record.posts['30'].is_removed, false);
    assert.equal(record.posts['30'].removed_at, null);
    assert.equal(record.posts['30'].versions.length, 2);
});

test('formatting, lazy-loading and reaction changes do not create content versions', () => {
    assert.equal(contentHash('<p class="one">Hello <b>world</b></p><img src="/a" loading="lazy">'), contentHash('<p class="two">Hello <b>world</b></p><img src="/a">'));
    assert.notEqual(contentHash('<a href="/a">link</a>'), contentHash('<a href="/b">link</a>'));
});

test('raw XenForo extraction uses data-content post IDs and records metadata', () => {
    const html = `<html><a href="/t/sample.123/page-3">3</a><article class="message message--post" data-content="post-901" data-author="Alice"><div class="message-userDetails"><a class="username" data-user-id="8">Alice</a></div><ul class="message-attribution-main"><li><time datetime="2026-09-06T00:01:00Z"></time></li></ul><ul class="message-attribution-opposite"><li><a href="/p/901">#2</a></li></ul><div class="message-body"><div class="bbWrapper"><p>Hello</p><img data-src="/image.jpg"><a href="/p/77">Earlier post</a></div></div><div class="message-lastEdit"><time data-time="1788652920"></time></div></article></html>`;
    const result = extractThreadSnapshot(html, url);
    assert.equal(result.pageCount, 3);
    assert.equal(result.complete, true);
    assert.equal(result.posts[0].post_id, '901');
    assert.equal(result.posts[0].author_id, '8');
    assert.equal(result.posts[0].current_visible_number, 2);
    assert.ok(result.posts[0].edited_at);
    assert.match(result.posts[0].current_content, /src="https:\/\/voz.vn\/image.jpg"/);
    assert.match(result.posts[0].current_content, /href="https:\/\/voz.vn\/p\/77"/);
    assert.equal(extractThreadSnapshot(html.replace('data-content="post-901"', ''), url).complete, false);
    assert.equal(extractLegacyPosts('<div class="voz-post" data-post-index="2">Unknown ID</div>', url).length, 0);
});

test('every sync visits old pages, detects edits/new posts on any page, and partial failure preserves missing posts', async t => {
    let run = 0, failing = false;
    const calls = [];
    const { service } = await fixture(t, { values: membership, fetchPage: async value => {
        const page = value.includes('page-2') ? 2 : 1; calls.push(page);
        if (page === 2 && failing) throw new Error('Network failed');
        return snapshot(page, 2, page === 1 ? [post(10, run ? 'Edited early page' : 'Original'), ...(run ? [post(20, 'New on page one', 2)] : [])] : [post(30, 'Last page', 3, 2)]);
    } });
    await service.tick(); run++;
    await service.tick();
    assert.deepEqual(calls, [1, 2, 1, 2]);
    let record = await service.archive(url);
    assert.equal(record.posts['10'].versions.length, 2);
    assert.ok(record.posts['20']);
    failing = true; await service.tick();
    record = await service.archive(url);
    assert.equal(record.sync_status, 'incomplete');
    assert.equal(record.posts['30'].is_removed, false);
});

test('pause persists across restart and stops synchronization without losing history', async t => {
    let count = 0;
    const { service, values } = await fixture(t, { values: membership, fetchPage: async () => { count++; return snapshot(1, 1, [post(10)]); } });
    await service.tick();
    await service.setActive(url, false);
    await service.tick();
    assert.equal(count, 1);
    assert.equal(values.cacheMembers[id].in_cache, true);
    assert.equal((await service.archive(url)).posts['10'].versions.length, 1);
    await service.initialize(); await service.tick();
    assert.equal(count, 1);
    await service.setActive(url, true); await service.syncOne(id);
    assert.equal(count, 2);
});

test('keyword phrases match title plus source only on new threads, never replies or old rediscovered threads', async t => {
    const old = { link: url, title: 'Apple Vision Pro', feedUrl: 'feed-A', pubDate: '2026-09-06T00:01:00Z' };
    const { service, values } = await fixture(t, { values: { articles: [old] } });
    await service.saveRules([{ keywords: ['Vision Pro'], source: 'feed-A', enabled: true }]);
    await service.observe([{ ...old, link: url + 'page-3', pubDate: '2026-09-06T00:02:00Z' }]);
    assert.equal(values.boardStates.length, 0);
    const fresh = { ...old, link: 'https://voz.vn/t/new.456/' };
    await service.observe([{ ...fresh, feedUrl: 'feed-B' }]);
    await service.observe([fresh]); // Existing identity becoming a source/title match is not a new article.
    assert.equal(values.boardStates.length, 0);
    await service.observe([{ ...fresh, link: 'https://voz.vn/t/new.789/' }]);
    assert.equal(values.boardStates.length, 1);
    assert.equal(values.cacheMembers['voz.vn:thread:789'].auto_added, true);
    await service.observe([{ ...fresh, link: 'https://voz.vn/t/new.789/page-9' }]);
    assert.equal(values.boardStates.length, 1);
});

test('dismissals extend on activity, expire and purge, without ever treating an old thread as new', async t => {
    const article = { link: url, title: 'New camera', feedUrl: 'feed-A' };
    const { service, values, advance } = await fixture(t);
    await service.saveRules([{ keywords: ['camera'], source: 'feed-A' }]);
    await service.observe([article]);
    values.boardStates = [];
    await service.reconcileMembership();
    assert.ok(values.cacheIdentityLedger.dismissals[id]);
    advance(29 * 86400000);
    await service.observe([{ ...article, link: url + 'page-2' }]);
    const expiry = values.cacheIdentityLedger.dismissals[id].expires_at;
    advance(2 * 86400000); await service.tick();
    assert.equal(values.cacheIdentityLedger.dismissals[id].expires_at, expiry);
    advance(29 * 86400000); await service.tick();
    assert.equal(values.cacheIdentityLedger.dismissals[id], undefined);
    await service.observe([article]);
    assert.equal(values.boardStates.length, 0);
    await service.cleanup();
    assert.equal(await service.archive(url), null, 'departed archives expire independently of dismissal tracking');
});

test('observed activity refreshes a dismissal at most once per six hours', async t => {
    const article = { link: url, title: 'New camera' };
    const { service, values, db, advance } = await fixture(t);
    await service.saveRules([{ keywords: ['camera'] }]);
    await service.observe([article]);
    await service.setFolder(article, null);
    const patch = t.mock.method(db, 'patchChildEntries');
    const original = values.cacheIdentityLedger.dismissals[id];
    const hour = 3600000;
    advance(hour);
    await service.observe([article, { ...article, link: url + 'page-2' }]);
    await service.observe([article]);
    assert.equal(patch.mock.callCount(), 0);
    assert.deepEqual(values.cacheIdentityLedger.dismissals[id], original);

    advance(5 * hour);
    await service.observe([article]);
    await service.observe([article]);
    assert.equal(patch.mock.callCount(), 1);
    assert.deepEqual(Object.keys(patch.mock.calls[0].arguments[1]), ['dismissals']);
    assert.deepEqual(values.cacheIdentityLedger.dismissals[id], {
        last_seen_at: original.last_seen_at + 6 * hour, expires_at: original.expires_at + 6 * hour
    });
    assert.equal(values.cacheMembers[id].in_cache, false);
});

test('observe reads only batch IDs, writes only changed identities, and leaves state intact on failure', async t => {
    const article = { link: url, title: 'Known thread', feedUrl: 'feed-A' };
    const { service, values, db, advance } = await fixture(t, { values: { articles: [article] } });
    const originalGet = db.get, originalPut = db.put, originalPutMany = db.putMany;
    db.get = async (key, options) => { assert.notEqual(key, 'cacheIdentityLedger'); return originalGet(key, options); };
    db.put = async (key, value) => { assert.notEqual(key, 'cacheIdentityLedger'); return originalPut(key, value); };
    db.putMany = async writes => { assert.ok(!Object.hasOwn(writes, 'cacheIdentityLedger')); return originalPutMany(writes); };
    const reads = t.mock.method(db, 'getChildEntries');
    const patch = t.mock.method(db, 'patchChildEntries');
    const before = structuredClone(values.cacheIdentityLedger.articles[id]);
    advance(60000);
    await service.observe([{ ...article, link: url + 'page-2' }]);
    await service.observe([article]);
    assert.equal(patch.mock.callCount(), 0);
    const fresh = { ...article, link: 'https://voz.vn/t/new.456/' };
    await service.observe([article, fresh, { ...fresh, link: fresh.link + 'page-2' }]);
    assert.deepEqual(reads.mock.calls.map(call => call.arguments[1]), [[id], [id], [id, 'voz.vn:thread:456']]);
    assert.equal(patch.mock.callCount(), 1);
    assert.deepEqual(Object.keys(patch.mock.calls[0].arguments[1].articles.upsert), ['voz.vn:thread:456']);
    assert.deepEqual(Object.keys(patch.mock.calls[0].arguments[1]), ['articles']);
    assert.ok(values.cacheIdentityLedger.articles['voz.vn:thread:456']);
    assert.deepEqual(values.cacheIdentityLedger.articles[id], before);
    const committed = structuredClone(values.cacheIdentityLedger);
    db.patchChildEntries = async () => { throw new Error('Disk unavailable'); };
    await assert.rejects(service.observe([{ ...article, link: 'https://voz.vn/t/new.789/' }]), /Disk unavailable/);
    assert.deepEqual(values.cacheIdentityLedger, committed, 'a failed save cannot leak an uncommitted identity');
});

test('history button is hidden for one version, visible for edits, and archived HTML is sanitized', () => {
    const record = reconcilePosts({ thread_id: id }, [post(10)], true);
    assert.doesNotMatch(renderArchive(record), /View change history/);
    reconcilePosts(record, [post(10, '<img src="x" onerror="alert(1)"><script>bad()</script>Updated')], true);
    const html = renderArchive(record);
    assert.match(html, /View change history/);
    assert.doesNotMatch(html, /onerror|<script/);
});

test('an unseen old thread with a recent reply date is not auto-added', async t => {
    const { service, values } = await fixture(t, { fetchPage: async () => snapshot(1, 1, [{ ...post(10), created_at: '2020-01-01T00:00:00Z' }]) });
    await service.saveRules([{ keywords: ['camera'], enabled: true }]);
    await service.observe([{ link: url, title: 'camera', pubDate: '2026-09-06T00:01:00Z' }]);
    assert.equal(values.boardStates.length, 0);
    assert.equal(values.cacheIdentityLedger.articles[id].pending, undefined);
});

test('new-article capture retries a temporary reader failure, without reclassifying later activity', async t => {
    let failed = true;
    const { service, values } = await fixture(t, { fetchPage: async () => {
        if (failed) throw new Error('Temporary offline');
        return snapshot(1, 1, [post(10)]);
    } });
    await service.saveRules([{ keywords: ['camera'], enabled: true }]);
    await service.observe([{ link: url, title: 'camera' }]);
    assert.equal(values.boardStates.length, 0);
    assert.ok(values.cacheIdentityLedger.articles[id].pending);
    failed = false;
    await service.tick();
    assert.equal(values.boardStates.length, 1);
    assert.equal(values.cacheIdentityLedger.articles[id].pending, undefined);
});

test('persisted pending rows are indexed and resolved by membership, folder moves and ticks', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'board-ledger-test-'));
    const owner = createSqliteDatabaseStore({ root });
    t.after(async () => { await owner.close(); await fs.rm(root, { recursive: true, force: true }); });
    const db = owner.env.RSS_DATA;
    const time = Date.parse('2026-09-06T00:00:00Z');
    const candidates = [url, 'https://voz.vn/t/manual.456/', 'https://voz.vn/t/moved.789/'].map(link => ({ link, title: 'New camera' }));
    const ids = candidates.map(canonicalIdentity);
    const ledgerKey = 'cacheIdentityLedger';
    await db.putMany({
        [ledgerKey]: JSON.stringify({ initialized_at: time, articles: Object.fromEntries(candidates.map((pending, i) =>
            [ids[i], { first_seen_at: time, last_seen_at: time, auto_added: false, pending }])), dismissals: {} }),
        cacheAutoRules: JSON.stringify([{ keywords: ['camera'], enabled: true }])
    });
    const get = db.get, put = db.put, putMany = db.putMany;
    db.get = (key, options) => { assert.notEqual(key, ledgerKey); return get(key, options); };
    db.put = (key, value) => { assert.notEqual(key, ledgerKey); return put(key, value); };
    db.putMany = (writes, options) => { assert.ok(!Object.hasOwn(writes, ledgerKey)); return putMany(writes, options); };
    const read = t.mock.method(db, 'getChildEntries');
    const service = createBoardCache({ env: { RSS_DATA: db }, directory: path.join(root, 'threads'), now: () => time,
        writeJson: (file, data) => fs.writeFile(file, JSON.stringify(data)),
        fetchPage: async () => snapshot(1, 1, [post(10)]) });
    await service.initialize();
    assert.deepEqual(read.mock.calls[0].arguments.slice(1), [[], { fields: ['initialized_at'], children: [] }]);
    assert.deepEqual(await db.getCacheLedgerPending(), candidates);

    await db.putMany({
        boardStates: JSON.stringify([candidates[1].link]),
        userPreferences: JSON.stringify({ boardFolderMappings: { [candidates[1].link]: 'cache' } })
    });
    await service.reconcileMembership();
    assert.deepEqual(await db.getCacheLedgerPending(), [candidates[0], candidates[2]]);
    await service.setFolder(candidates[2], 'Reading');
    assert.deepEqual(await db.getCacheLedgerPending(), [candidates[0]]);
    await service.tick();
    assert.deepEqual(await db.getCacheLedgerPending(), []);
    const { fields, children } = await db.getChildEntries(ledgerKey, ids, { fields: ['initialized_at'], children: ['articles'] });
    assert.equal(fields.initialized_at, time);
    assert.ok(ids.every(entryId => !Object.hasOwn(children.articles[entryId], 'pending')));
    assert.deepEqual(ids.map(entryId => children.articles[entryId].auto_added), [true, false, false]);
});

test('a Board move retries against the pins written immediately before its ledger patch', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rss-board-pin-test-'));
    const store = createSqliteDatabaseStore({ root });
    t.after(async () => { await store.close(); await fs.rm(root, { recursive: true, force: true }); });
    await fs.writeFile(path.join(root, 'database.json'), JSON.stringify({ feeds: '[]', articles: '[]' }));
    const db = store.env.RSS_DATA;
    const service = createBoardCache({ env: store.env, directory: path.join(root, 'threads') });
    await service.initialize();
    const otherPin = 'https://example.test/repaired-elsewhere';
    const patch = db.patchChildEntries;
    let attempts = 0;
    t.mock.method(db, 'patchChildEntries', async (...args) => {
        if (args[2].expectedDigests && ++attempts === 1) await db.put('boardStates', JSON.stringify([otherPin]));
        return patch(...args);
    });
    await service.setFolder({ link: url, title: 'VOZ' }, 'Reading');
    assert.equal(attempts, 2);
    assert.deepEqual(await db.get('boardStates', { type: 'json' }), [otherPin, canonicalUrl(url)]);
});

test('an explicit folder move cancels an auto-cache candidate during its fetch', async t => {
    let release, signalStarted;
    const gate = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { signalStarted = resolve; });
    const { service, values, db } = await fixture(t, { fetchPage: async () => {
        signalStarted();
        await gate;
        return snapshot(1, 1, [post(10)]);
    } });
    const article = { link: url, title: 'New camera' };
    await service.saveRules([{ keywords: ['camera'] }]);
    const observing = service.observe([article]);
    try {
        await started;
        assert.deepEqual(await db.getCacheLedgerPending(), [article]);
        await service.setFolder(article, 'Reading');
        assert.deepEqual(await db.getCacheLedgerPending(), []);
    } finally {
        release();
        await observing;
    }
    assert.equal(values.userPreferences.boardFolderMappings[values.boardStates[0]], 'Reading');
    assert.equal(values.cacheMembers[id], undefined);
    assert.equal(values.cacheIdentityLedger.articles[id].auto_added, false);
});

test('pausing an in-flight scan prevents later page requests and deletion inference', async t => {
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const calls = [];
    const { service } = await fixture(t, { values: membership, fetchPage: async value => {
        calls.push(value);
        if (value.includes('page-2')) { await pending; return snapshot(2, 3, [post(30, 'Third', 3, 2)]); }
        return snapshot(1, 3, [post(10)]);
    } });
    const syncing = service.tick();
    while (calls.length < 2) await new Promise(resolve => setImmediate(resolve));
    await service.setActive(url, false);
    release(); await syncing;
    assert.equal(calls.length, 2);
    const record = await service.archive(url);
    assert.equal(record.sync_status, 'incomplete');
    assert.equal(record.active_caching, false);
});

test('migrated cached copies remain as historical versions after the first new scan', async t => {
    const { service } = await fixture(t, { values: membership, options: { loadLegacy: async () => [{ posts: [post(10, 'Legacy original')], content: '<p>Old full page</p>', captured_at: '2026-08-01T00:00:00Z' }] } });
    await service.tick();
    const record = await service.archive(url);
    assert.equal(record.posts['10'].versions.length, 2);
    assert.equal(record.posts['10'].versions[0].content, '<p>Legacy original</p>');
    assert.equal(record.posts['10'].versions[0].captured_at, '2026-08-01T00:00:00Z');
    assert.equal(record.legacy_snapshots[0].content, '<p>Old full page</p>');
});

test('atomic folder updates preserve other folders and create dismissals on removal', async t => {
    const { service, values } = await fixture(t);
    const article = { link: url, title: 'New camera' };
    await service.saveRules([{ keywords: ['camera'] }]);
    await service.observe([article]);
    await service.setFolder({ link: 'https://example.test/report', title: 'Report' }, 'Research / notes');
    assert.equal(values.userPreferences.boardFolderMappings[values.boardStates.find(link => link.includes('voz.vn'))], 'cache');
    await service.setFolder(article, null);
    assert.equal(values.cacheMembers[id].in_cache, false);
    assert.ok(values.cacheIdentityLedger.dismissals[id]);
    assert.equal(values.boardStates.length, 1);
    assert.equal(values.userPreferences.boardFolderMappings['https://example.test/report'], 'Research / notes');
    assert.ok((await service.archive(url)).posts['10']);
});

test('archive navigation returns only the requested page and retains removed posts and its page snapshots', async () => {
    const { archivePage } = await import('../src/board/presentation.js');
    const record = { thread_id: id, url, posts: { 10: post(10), 30: { ...post(30, 'Page two', 21, 2), is_removed: true } }, legacy_snapshots: [{ url, content: 'first' }, { url: url.replace(/\/$/,'')+'/page-2', content: 'second' }] };
    const first = archivePage(record, url);
    const second = archivePage(record, url+'page-2');
    assert.deepEqual(Object.keys(first.record.posts), ['10', '30']);
    assert.deepEqual(Object.keys(second.record.posts), []);
    assert.equal(first.record.posts['30'].is_removed, true, 'removed posts follow their preceding live neighbour');
    assert.equal(second.pagination.currentPage, 2);
    assert.equal(second.pagination.prevUrl, first.url);
    assert.equal(first.pagination.nextUrl, second.url);
    assert.equal(second.pagination.nextUrl, null);
    assert.equal(second.record.legacy_snapshots[0].content, 'second');
    assert.equal(Object.keys(record.posts).length, 2);
});

test('quote controls, attribution links, retina emoji and wrappers do not pretend to be edits', async () => {
    const { meaningfulVersions } = await import('../src/board/thread-model.js');
    const old = '<blockquote class="voz-quote"><div>Member said:</div><div>Hello <img class="smilie" src="https://data.voz.vn/smile_2x.png" alt=":smile:"></div></blockquote>Reply';
    const raw = '<blockquote><div><a class="bbCodeBlock-sourceJump" href="/goto/post?id=12">Member said:</a></div><div>Hello <img class="smilie" src="https://data.voz.vn/smile.png" alt=":smile:"></div><div class="bbCodeBlock-expandLink"><a>Click to expand...</a></div></blockquote>Reply';
    assert.equal(contentHash(old), contentHash(raw));
    const record = reconcilePosts({ thread_id:id, url }, [post(10, old)], true);
    reconcilePosts(record, [post(10, raw)], true);
    assert.equal(record.posts['10'].versions.length, 1);
    const persisted = { versions: [{content:old}, {content:raw}, {content:raw.replace('Reply','Edited reply')}] };
    assert.equal(meaningfulVersions(persisted,url).length, 2);
    assert.equal(persisted.versions.length, 3, 'original captures are never deleted');
});

test('archive renderer retains avatars and promotes lazy body images to usable absolute sources', () => {
    const record = reconcilePosts({thread_id:id,url}, [{...post(10,'<img data-src="/attachments/photo.jpg">'),author_avatar:'https://data.voz.vn/avatar.jpg'}],true);
    const html=renderArchive(record);
    assert.match(html,/src="https:\/\/data.voz.vn\/avatar.jpg"/);
    assert.match(html,/src="https:\/\/voz.vn\/attachments\/photo.jpg"/);
});

test('keywords normalize on save only, with case-insensitive deduplication', async t => {
    const {service,values} = await fixture(t,{values:{cacheAutoRules:[{id:'old',keywords:['Vingroup','VINGROUP',' PHẠM NHẬT VƯỢNG '],enabled:true}]}});
    assert.deepEqual(values.cacheAutoRules[0].keywords,['Vingroup','VINGROUP',' PHẠM NHẬT VƯỢNG '], 'startup does not rewrite rules');
    const rules=await service.saveRules([{keywords:['VinFast','VINFAST',' Green SM ']}]);
    assert.deepEqual(rules[0].keywords,['vinfast','green sm']);
});

test('an existing Board rule matches Vietnamese tone variants and saves a single standard keyword', async t => {
    const rule = { id: 'old', keywords: ['CỪƠI', 'cười'], enabled: true, source: 'feed-A' };
    const { service, values } = await fixture(t, { values: { cacheAutoRules: [rule] } });
    assert.deepEqual((await service.status()).rules[0].keywords, ['cười']);
    assert.deepEqual(values.cacheAutoRules[0].keywords, ['CỪƠI', 'cười']);
    const fresh = { link: url, title: 'CỪƠI cùng bạn', feedUrl: 'feed-A', pubDate: '2026-09-06T00:01:00Z' };
    await service.observe([fresh,
        { ...fresh, link: 'https://voz.vn/t/other.456/', feedUrl: 'feed-B' },
        { ...fresh, link: 'https://voz.vn/t/untoned.789/', title: 'cươi cùng bạn' }]);
    assert.deepEqual(values.boardStates, [canonicalUrl(url)]);
    assert.deepEqual((await service.saveRules([rule]))[0].keywords, ['cười']);
    assert.deepEqual(values.cacheAutoRules[0].keywords, ['cười']);
});

test('post resume resolves the archived permanent ID even after renumbering', async()=>{
    const {archivePage}=await import('../src/board/presentation.js');
    const record={thread_id:id,url,posts:{10:post(10),30:post(30,'Moved',79,4)},legacy_snapshots:[]};
    const page=archivePage(record,url.replace(/\/$/,'')+'/post-30');
    assert.equal(page.pagination.currentPage,4);assert.deepEqual(Object.keys(page.record.posts),['30']);
});

test('confirmed removal changes cache status and stops syncing without erasing posts',async t=>{
    let removed=false;
    const {service,values}=await fixture(t,{values:membership,fetchPage:async()=>removed?{isDeletedSource:true}:snapshot(1,1,[post(10)])});
    await service.syncOne(id);removed=true;await service.syncOne(id);
    const record=await service.archive(url);
    assert.equal(record.source_removed,true);assert.ok(record.posts['10']);
    assert.equal(values.cacheMembers[id].active_caching,false);
    assert.equal(values.cacheMembers[id].source_removed,true);
});

test('temporary fetch errors do not conclude that a source was removed',async t=>{
    const {service,values}=await fixture(t,{values:membership,fetchPage:async()=>{throw Error('Timeout')}});
    await service.syncOne(id);
    assert.equal(values.cacheMembers[id].source_removed,false);
    assert.equal(values.cacheMembers[id].active_caching,true);
    assert.equal(values.cacheMembers[id].sync_status,'incomplete');
});

test('Board deduplicates thread URL variants without merging separate threads with identical titles',async()=>{
    const {deduplicateBoardArticles}=await import('../src/routes/data-routes.js');
    const list=deduplicateBoardArticles([{link:url,title:'Same'},{link:url+'unread',title:'Same',image:'photo.jpg'},{link:'https://voz.vn/t/other.456',title:'Same'}]);
    assert.equal(list.length,2);assert.equal(list[0].image,'photo.jpg');
});

test('leaving Cache releases live refresh ownership but preserves history', async t => {
    const { service } = await fixture(t, { values: membership });
    await service.tick();
    await service.setActive(url, false);
    assert.equal(await service.managed(url), true, 'paused Cache still owns its archive');
    await service.setFolder({ link: url }, 'Reading');
    assert.equal(await service.managed(url), false);
    assert.ok((await service.archive(url)).posts['10']);
});

test('sync starts at page one when Board stores an unread link', async t => {
    const unread = url + 'unread';
    const calls = [];
    const { service } = await fixture(t, { values: {
        boardStates: [unread], userPreferences: { boardFolderMappings: { [unread]: 'cache' } },
        cacheMembers: { [id]: { thread_id: id, url: unread, article: { link: unread }, in_cache: true, active_caching: true } }
    }, fetchPage: async value => {
        calls.push(value);
        return value.endsWith('/page-2') ? snapshot(2, 2, [post(20, 'Reply', 2, 2)]) : snapshot(1, 2, [post(10)]);
    } });
    await service.tick();
    assert.deepEqual(calls, [url.slice(0, -1), url + 'page-2']);
    assert.equal((await service.archive(url)).sync_status, 'complete');
});

test('ordinary reader skips retained archives outside Cache and serves paused Cache', async () => {
    const { registerBoardCacheRoutes } = await import('../src/routes/board-cache-routes.js');
    const routes = new Map();
    let managed = false, reads = 0, next = 0, response;
    registerBoardCacheRoutes({ app: { get: (path, ...handlers) => routes.set(path, handlers.at(-1)), post() {}, put() {} }, boardCache: {
        managed: async () => managed,
        articlePage: async () => { reads++; return { url, content: 'Cached post', archive: true, active_caching: false }; }
    } });
    const handler = routes.get('/api/article-content');
    const res = { set() {}, json: data => { response = data; } };
    await handler({ query: { url } }, res, () => next++);
    assert.equal(next, 1);
    assert.equal(reads, 0);
    managed = true;
    await handler({ query: { url } }, res, e => { throw e; });
    assert.equal(response.archive, true);
    assert.equal(response.active_caching, false);
    for (const flag of ['bypassCache', 'bypassBoardCache', 'frontier']) {
        await handler({ query: { url, [flag]: '1' } }, res, () => next++);
    }
    assert.equal(next, 4);
    assert.equal(reads, 1);
});

test('stale folder snapshots cannot evict an auto-added thread or create a dismissal', async t => {
    const { service, values } = await fixture(t);
    const article = { link: url, title: 'VinFast news' };
    await service.saveRules([{ keywords: ['vinfast'] }]);
    await service.observe([article]);
    await service.updatePreference('boardFolderMappings', {});
    await service.reconcileMembership();
    assert.equal(values.cacheMembers[id].in_cache, true);
    assert.equal(values.cacheMembers[id].active_caching, true);
    assert.equal(values.userPreferences.boardFolderMappings[values.cacheMembers[id].url], 'cache');
    assert.equal(values.cacheIdentityLedger.dismissals[id], undefined);
    await service.updatePreference('boardFolderMappings', { [url + 'unread']: 'old-folder' });
    await service.reconcileMembership();
    assert.equal(values.cacheMembers[id].in_cache, true);
    await service.setFolder(article, 'Reading');
    await service.reconcileMembership();
    assert.equal(values.cacheMembers[id].in_cache, false);
    assert.ok(values.cacheIdentityLedger.dismissals[id]);
    await service.observe([article]);
    assert.equal(values.cacheMembers[id].in_cache, false, 'explicit moves are respected');
});

test('missing mappings are repaired without resuming paused Cache members', async t => {
    const { service, values } = await fixture(t, { values: membership });
    await service.setActive(url, false);
    values.userPreferences.boardFolderMappings = {};
    await service.reconcileMembership();
    assert.equal(values.cacheMembers[id].in_cache, true);
    assert.equal(values.cacheMembers[id].active_caching, false);
    assert.equal(values.userPreferences.boardFolderMappings[values.cacheMembers[id].url], 'cache');
    assert.equal(values.cacheIdentityLedger.dismissals[id], undefined);
    values.boardStates = [];
    await service.reconcileMembership();
    assert.equal(values.cacheMembers[id].in_cache, false, 'removing the pin still removes membership');
});

test('concurrent reading-position and folder saves preserve both updates', async t => {
    const { service, values } = await fixture(t);
    await Promise.all([
        service.updatePreference('voz_last_read_post_123', { postId: '10' }),
        service.setFolder({ link: url }, 'Reading'),
        service.updatePreference('theme', 'light')
    ]);
    assert.equal(values.userPreferences.voz_last_read_post_123.postId, '10');
    assert.equal(values.userPreferences.theme, 'light');
    assert.equal(values.userPreferences.boardFolderMappings[values.boardStates[0]], 'Reading');
});

test('moving a pinned article writes only its folder mapping and unchanged saves write nothing', async t => {
    const { service, values, db } = await fixture(t);
    const a = { link: 'https://example.org/a', title: 'A' }, b = { link: 'https://example.org/b', title: 'B' };
    await service.setFolder(a, 'one'); await service.setFolder(b, 'one');
    const original = db.putMany, calls = [];
    db.putMany = async (writes, options) => { calls.push({ keys: Object.keys(writes), options }); return original(writes); };
    const result = await service.setFolder(a, 'two', { compact: true });
    assert.deepEqual(calls[0].keys, ['userPreferences']);
    assert.equal(calls[0].options.lightweight, true);
    assert.deepEqual(values.boardStates, [a.link, b.link]);
    assert.equal(result.folder, 'two'); assert.equal(result.boardStates, undefined); assert.equal(result.userPreferences, undefined);
    await service.setFolder(a, 'two', { compact: true });
    assert.equal(calls.length, 1);
});

test('a long scan does not block the next minute from refreshing a completed thread', async t => {
    const shortUrl = 'https://voz.vn/t/short.456';
    const shortId = canonicalIdentity(shortUrl);
    let releaseLong, longStarted;
    const gate = new Promise(resolve => { releaseLong = resolve; });
    const started = new Promise(resolve => { longStarted = resolve; });
    let shortFetches = 0, longPageFetches = 0, active = 0, peak = 0;
    const { service } = await fixture(t, { values: {
        boardStates: [url, shortUrl], userPreferences: { boardFolderMappings: { [url]: 'cache', [shortUrl]: 'cache' } }
    }, fetchPage: async value => {
        active++; peak = Math.max(peak, active);
        try {
            if (value.includes('.456')) { shortFetches++; return snapshot(1, 1, [post(40)]); }
            if (value.includes('page-2')) { longPageFetches++; longStarted(); await gate; return snapshot(2, 2, [post(20, 'Page two', 2, 2)]); }
            return snapshot(1, 2, [post(10)]);
        } finally { active--; }
    } });
    const first = service.tick();
    try {
        await started;
        await service.syncOne(shortId);
        const previous = shortFetches;
        await service.tick();
        assert.equal(shortFetches, previous + 1);
        assert.equal(longPageFetches, 1, 'long thread must not overlap itself');
        assert.ok(peak <= 2, 'page fetching remains bounded');
    } finally { releaseLong(); await first; }
});


test('reader page cache follows syncs, permanent post positions, pause and dismissal', async t => {
    let body = 'Original';
    const { service } = await fixture(t, { values: membership, fetchPage: async () => snapshot(1, 1, [post(10, body)]) });
    await service.tick();
    const first = await service.articlePage(url);
    assert.match(first.content, /Original/);
    assert.deepEqual(await service.articlePage(url), first);
    assert.match((await service.articlePage(url + 'post-10')).content, /Original/);
    body = 'Updated content';
    await service.tick();
    const updated = await service.articlePage(url);
    assert.match(updated.content, /Updated content/);
    assert.notEqual(updated.content, first.content);
    await service.setActive(url, false);
    assert.equal((await service.articlePage(url)).active_caching, false);
    await service.setFolder({ link: url }, 'general');
    assert.equal(await service.articlePage(url), null);
});

test('Board folders and Read Later protect history; leaving both starts 14 days', async t => {
    const { service, values, advance } = await fixture(t, { values: membership });
    await service.tick();
    await service.setFolder({ link: url }, 'reading');
    assert.equal(values.cacheMembers[id].left_cache_at, null);
    advance(30 * 86400000); await service.cleanup();
    assert.ok(await service.archive(url));
    values.savedStates = [url];
    await service.setFolder({ link: url }, null);
    advance(30 * 86400000); await service.cleanup();
    assert.ok(await service.archive(url));
    assert.equal(values.cacheMembers[id].left_cache_at, null);
    values.savedStates = [];
    await service.reconcileMembership();
    assert.ok(values.cacheMembers[id].left_cache_at);
    advance(13 * 86400000); await service.cleanup();
    assert.ok(await service.archive(url));
    values.savedStates = [url]; await service.reconcileMembership();
    assert.equal(values.cacheMembers[id].left_cache_at, null);
    values.savedStates = []; await service.reconcileMembership();
    advance(14 * 86400000); await service.cleanup();
    assert.equal(await service.archive(url), null);
    assert.ok(values.cacheMembers[id].archive_expired_at);
});

test('legacy departed archives start their 14-day clock at migration', async t => {
    const { service, values, advance } = await fixture(t, { values: membership });
    await service.tick(); await service.setFolder({ link: url }, null);
    delete values.cacheMembers[id].left_cache_at;
    await service.cleanup();
    assert.ok(values.cacheMembers[id].left_cache_at);
    advance(14 * 86400000 - 1); await service.cleanup();
    assert.ok(await service.archive(url));
    advance(1); await service.cleanup();
    assert.equal(await service.archive(url), null);
});

test('confirmed removed snapshots stay protected while pinned', async t => {
    let removed = false;
    const { service, values, advance } = await fixture(t, { values: membership, fetchPage: async () => removed ? { isDeletedThread: true } : snapshot(1, 1, [post(10)]) });
    await service.tick(); removed = true; await service.tick();
    assert.ok(values.cacheMembers[id].removed_at);
    advance(14 * 86400000 - 1); await service.cleanup();
    assert.ok(await service.archive(url));
    advance(1); await service.cleanup();
    assert.ok(await service.archive(url));
    assert.ok(await service.articlePage(url));
    assert.equal(values.cacheMembers[id].in_cache, true);
});

test('moving and removing a decoded Google News Board entry honor both membership aliases', async t => {
    const originalLink = 'https://news.google.com/read/example';
    const link = 'https://example.test/publisher';
    const { service, values } = await fixture(t, { values: {
        boardStates: [originalLink, link],
        userPreferences: { boardFolders: ['Reading'], boardFolderMappings: { [originalLink]: 'Reading' } }
    } });
    const article = { link, originalLink };
    await service.setFolder(article, 'Research');
    assert.deepEqual(values.boardStates, [originalLink, link]);
    assert.deepEqual(values.userPreferences.boardFolderMappings, { [link]: 'Research' });
    await service.setFolder(article, null);
    assert.deepEqual(values.boardStates, []);
    assert.deepEqual(values.userPreferences.boardFolderMappings, {});
});
