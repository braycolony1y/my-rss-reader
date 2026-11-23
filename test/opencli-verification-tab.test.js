import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createBrowserFetchQueue } from '../src/browser/fetch-queue.js';
import { createOpenCliVerificationPage, createOpenCliVerificationWorkspaces, openVerificationTab } from '../src/browser/opencli-verification-tab.js';

const target = { origin: 'https://voz.vn', url: 'https://voz.vn/t/fixture.1' };
const usable = { title: 'A thread', url: target.url, size: 300, readyState: 'complete', status: 200, contentHtml: 'Posts' };
const challenged = { ...usable, url: target.origin + '/', title: 'Just a moment...', status: 403 };

function fakePage(snapshot) {
    const calls = [];
    const options = { session: 'test', surface: 'browser', preferredContextId: 'reader' };
    const page = createOpenCliVerificationPage(options, async (routing, action, details) => {
        assert.deepEqual(routing, options);
        calls.push([action, details.op || details.page, details.url || details.page]);
        if (action === 'exec') return { data: snapshot };
        if (details.op === 'new') return { page: 'new-target' };
        return {};
    });
    return { page, calls, snapshot: value => { snapshot = value; } };
}

test('a challenged origin tab is selected, kept out of the fetch queue, and released without closing', async () => {
    const fake = fakePage(challenged);
    const queue = createBrowserFetchQueue({ canFetchConcurrently: () => true });
    const tab = await openVerificationTab(target, {
        acquireExisting: [() => ({ page: fake.page, target: 'reused-target', release: queue.tryReserve() })],
        createPage: () => assert.fail('reused tab should not allocate another')
    });
    assert.deepEqual(fake.calls, [
        ['exec', 'reused-target', 'reused-target'],
        ['tabs', 'select', 'reused-target']
    ]);
    let fetched = false;
    const fetch = queue.run(target.url, () => { fetched = true; }, 0);
    assert.equal(fetched, false);
    assert.equal(await tab.check(), false);
    assert.equal(tab.challengeObserved, true);
    fake.snapshot({ ...usable, url: target.origin + '/' });
    assert.equal(await tab.check(), true);
    assert.equal(fetched, false);
    await tab.close();
    await fetch;
    assert.equal(fetched, true);
    assert.ok(fake.calls.every(([action, op]) => action !== 'tabs' || op === 'select'));
});

test('without a reusable challenge, create and select the exact article and close its workspace', async () => {
    const existing = fakePage({ ...usable, url: target.origin + '/other' });
    const fresh = fakePage({ ...usable, url: 'about:blank' });
    let released = 0;
    const tab = await openVerificationTab(target, {
        acquireExisting: [() => ({ page: existing.page, target: 'existing-target', release: () => { released++; } })],
        createPage: () => fresh.page
    });
    assert.equal(released, 1);
    assert.deepEqual(existing.calls, [['exec', 'existing-target', 'existing-target']]);
    assert.deepEqual(fresh.calls, [
        ['tabs', 'new', target.url],
        ['tabs', 'select', 'new-target']
    ]);
    assert.equal(tab.challengeObserved, false);
    for (const snapshot of [
        { ...usable, url: 'about:blank' },
        { ...usable, url: 'https://other.test' },
        { ...usable, readyState: 'loading' },
        { ...usable, status: 403 },
        { ...usable, challengeMarker: true },
        { ...usable, size: 0 }
    ]) {
        fresh.snapshot(snapshot);
        assert.equal(await tab.check(), false);
    }
    fresh.snapshot(usable);
    assert.equal(await tab.check(), true);
    assert.equal(tab.challengeObserved, true);
    await tab.close();
    await tab.close();
    assert.deepEqual(fresh.calls.filter(([action]) => action === 'close-window'), [
        ['close-window', undefined, undefined]
    ]);
});

test('failed selection closes the owned workspace and reports the error', async () => {
    const closed = [];
    const warnings = [];
    const result = await openVerificationTab(target, {
        createPage: () => ({
            newTab: async () => 'own-tab',
            selectTab: async () => { throw Error('target disappeared'); },
            closeWorkspace: async () => { closed.push('workspace'); }
        }),
        logger: { warn: message => warnings.push(message) }
    });
    assert.equal(result, null);
    assert.deepEqual(closed, ['workspace']);
    assert.match(warnings[0], /target disappeared/);
});

test('failed or timed-out tabs new still closes its workspace without a target ID', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const warnings = [];
    const logger = { warn: message => warnings.push(message) };
    const closes = [];
    for (const [mode, newTab] of [
        ['failed', () => { throw new Error('new failed'); }],
        ['timed out', () => new Promise(() => {})]
    ]) {
        let start;
        const started = new Promise(resolve => { start = resolve; });
        const opening = openVerificationTab(target, {
            createPage: () => ({ newTab: () => { start(); return newTab(); }, closeWorkspace: () => closes.push(mode) }), logger
        });
        await started;
        if (mode === 'timed out') t.mock.timers.tick(8000);
        assert.equal(await opening, null);
    }
    assert.deepEqual(closes, ['failed', 'timed out']);
    assert.match(warnings[0], /new failed/);
    assert.match(warnings[1], /timed out/);
});

test('aborting preparation releases the borrowed tab even if its daemon command hangs', async () => {
    const preparation = new AbortController();
    let releases = 0;
    let inspectStarted;
    const inspecting = new Promise(resolve => { inspectStarted = resolve; });
    const opening = openVerificationTab(target, {
        signal: preparation.signal,
        acquireExisting: [() => ({
            target: 'borrowed', release: () => { releases++; },
            page: { inspect: () => { inspectStarted(); return new Promise(() => {}); } }
        })],
        createPage: () => assert.fail('must stop before opening another tab')
    });
    await inspecting;
    preparation.abort();
    assert.equal(await opening, null);
    assert.equal(releases, 1);
});

test('startup cleanup closes tracked workspaces on the original profile and retains failed closes for retry', async t => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'rss-verification-'));
    t.after(() => rm(dataDir, { force: true, recursive: true }));
    const directory = path.join(dataDir, 'remote-verification-workspaces');
    const warnings = [];
    const calls = [];
    let connected = false;
    const deps = {
        resolveContext: async () => 'original-profile',
        logger: { warn: message => warnings.push(message) },
        send: async (...args) => {
            calls.push(args);
            if (!connected) throw new Error('profile disconnected');
            return {};
        }
    };
    const workspaces = createOpenCliVerificationWorkspaces(dataDir, deps);
    await workspaces.createPage({ surface: 'browser', preferredContextId: 'configured-profile' });
    const [name] = await readdir(directory);
    assert.match(name, /^rss-verification-[0-9a-f-]+$/);
    await writeFile(path.join(directory, 'rss-reader-workspace'), 'other-profile');
    const restarted = createOpenCliVerificationWorkspaces(dataDir, deps);
    await restarted.cleanup();
    assert.match(warnings[0], /profile disconnected/);
    assert.ok((await readdir(directory)).includes(name));
    connected = true;
    await restarted.cleanup();
    assert.deepEqual(calls, Array.from({ length: 2 }, () => [
        { session: name, contextId: 'original-profile', surface: 'browser' }, 'close-window', {}
    ]));
    assert.deepEqual(await readdir(directory), ['rss-reader-workspace']);
});

test('the clearance probe bounds DOM text collection and its UTF-8 result', async t => {
    const dom = new JSDOM('<title>Just a moment...</title><body><h1></h1><style></style><p></p></body>', {
        url: target.url, runScripts: 'outside-only'
    });
    t.after(() => dom.window.close());
    const { document, Node } = dom.window;
    dom.window.TextEncoder = TextEncoder;
    dom.window.performance.getEntriesByType = () => [{ responseStatus: 403 }];
    document.querySelector('h1').append('漢'.repeat(10_000));
    document.querySelector('style').append('unused'.repeat(10_000));
    document.querySelector('p').append('é'.repeat(10_000));
    Object.defineProperty(Node.prototype, 'textContent', { get: () => assert.fail('must not read full textContent') });
    const page = createOpenCliVerificationPage({}, async (_options, _action, { code }) => ({ data: dom.window.eval(code) }));
    const snapshot = await page.inspect('target');
    assert.equal(snapshot.title, 'Just a moment...');
    assert.equal(snapshot.status, 403);
    assert.ok(Buffer.byteLength(snapshot.contentHtml) <= 2300);
    assert.ok(snapshot.size >= 80);
    assert.doesNotMatch(snapshot.contentHtml, /unused/);
});

test('probe results are conservative: unknown status, challenge frames and challenge titles are not clear', async () => {
    const fresh = fakePage(usable);
    const debug = [];
    const tab = await openVerificationTab(target, {
        acquireExisting: [], createPage: () => fresh.page,
        logger: { debug: message => debug.push(message), warn() {} }
    });
    for (const snapshot of [
        null,
        { ...usable, status: 0 },
        { ...usable, challengeFrame: true },
        { ...usable, title: 'Just a moment...' },
        { ...usable, title: 'Attention Required! | Cloudflare' },
        { ...usable, title: 'Verify you are human' },
        { ...usable, title: 'Checking your browser before accessing' }
    ]) {
        fresh.snapshot(snapshot);
        assert.equal(await tab.check(), false, JSON.stringify(snapshot));
    }
    assert.equal(tab.challengeObserved, true);
    fresh.snapshot(usable);
    assert.equal(await tab.check(), true);
    // One log line per state change, not per poll.
    const before = debug.length;
    assert.equal(await tab.check(), true);
    assert.equal(await tab.check(), true);
    assert.equal(debug.length, before);
    assert.match(debug.at(-1), /usable status=200/);
});

test('the raise marker is set through the tab and restored, and the probe ignores it', async () => {
    const scripts = [];
    const page = createOpenCliVerificationPage({ session: 'test' }, async (_routing, action, details) => {
        if (action === 'exec') { scripts.push(details.code); return { data: true }; }
        return details.op === 'new' ? { page: 'new-target' } : {};
    });
    const tab = await openVerificationTab(target, { acquireExisting: [], createPage: () => page });
    let marker;
    const raised = await tab.raise({
        raise: async ({ setMarker, clearMarker }) => {
            marker = 'rss-verify-0a1b2c3d';
            await setMarker(marker);
            await clearMarker(marker);
            return true;
        }
    });
    assert.equal(raised, true);
    assert.equal(scripts.length, 2);
    assert.match(scripts[0], /\[rss-verify-0a1b2c3d\] /);
    assert.match(scripts[1], /slice/);
    assert.equal(await tab.raise(null), false);
    await tab.close();
    assert.equal(await tab.raise({ raise: () => assert.fail('closed tab') }), false);
});

test('the probe script strips the raise marker from the reported title', () => {
    const dom = new JSDOM('<title>[rss-verify-0a1b2c3d] Just a moment...</title><body><h1>x</h1></body>', { runScripts: 'outside-only' });
    const calls = [];
    const page = createOpenCliVerificationPage({}, async (_routing, _action, details) => { calls.push(details.code); return { data: {} }; });
    return page.inspect('t').then(() => {
        dom.window.performance.getEntriesByType = () => [{ responseStatus: 200 }];
        dom.window.TextEncoder ??= TextEncoder;
        const snapshot = dom.window.eval(calls[0]);
        assert.equal(snapshot.title, 'Just a moment...');
    });
});
