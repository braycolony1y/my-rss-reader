import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { withArticleFetchLane } from '../src/articles/fetch-lanes.js';
import { articleSourceCooldown } from '../src/articles/source-cooldown.js';
import { createBrowserFetchQueue } from '../src/browser/fetch-queue.js';
import { createOpenCliVerificationPage, createOpenCliVerificationWorkspaces, openVerificationTab } from '../src/browser/opencli-verification-tab.js';
import { acquireOpenCliBrowserOriginLease, getOpenCliResourceState, openOpenCliVerificationTab, releaseOpenCliBrowserOriginLease, runOpenCliBrowserFetch, runOpenCliReader } from '../src/opencli-reader.js';
import { createRemoteVerificationSessions } from '../src/remote-view/verification-sessions.js';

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
    const opened = Promise.withResolvers();
    const released = Promise.withResolvers();
    const verification = queue.run('verification', async () => {
        opened.resolve(await openVerificationTab(target, {
            acquireExisting: [() => ({ page: fake.page, target: 'reused-target', release: released.resolve })],
            createPage: () => assert.fail('reused tab should not allocate another')
        }));
        await released.promise;
    }, 0, { exclusive: true });
    const tab = await opened.promise;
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
    await verification;
    await fetch;
    assert.equal(fetched, true);
    assert.ok(fake.calls.every(([action, op]) => action !== 'tabs' || op === 'select'));
});

test('Solve it here waits for the busy VOZ tab, clears its cooldown, and retries from that target', async t => {
    const pageId = 'voz-shared';
    const calls = [];
    const directStarted = Promise.withResolvers();
    const finishDirect = Promise.withResolvers();
    let snapshot = challenged;
    let readinessChecks = 0;
    let navigations = 0;
    const articleHtml = '<html><body>Verified VOZ thread</body></html>';
    const storage = new Map();
    await articleSourceCooldown.initialize({
        get: key => JSON.parse(storage.get(key) || '{}'),
        put: (key, value) => storage.set(key, value)
    });
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        if (url === target.url) {
            calls.push({ action: 'direct' });
            directStarted.resolve();
            await finishDirect.promise;
            return new Response('<title>Just a moment...</title>', { status: 403 });
        }
        assert.equal(url, 'http://127.0.0.1:19825/command');
        const command = JSON.parse(init.body);
        calls.push(command);
        assert.equal(command.session, 'rss-browser-fetch-voz-vn');
        assert.equal(command.surface, 'browser');
        assert.ok(!command.page || command.page === pageId);
        let data;
        switch (command.action) {
            case 'cookies':
            case 'network-capture-read':
                data = [];
                break;
            case 'tabs':
                assert.equal(command.op, 'select');
                break;
            case 'navigate':
                assert.equal(command.url, target.origin + '/');
                navigations++;
                break;
            case 'network-capture-start':
                break;
            case 'exec':
                if (command.code.startsWith('location.assign(')) {
                    assert.ok(command.code.includes(target.origin + '/'));
                    navigations++;
                } else if (command.code.includes('href: location.href')) {
                    data = { href: snapshot.url, readyState: snapshot.readyState };
                } else if (command.code.includes('createTreeWalker')) {
                    data = snapshot;
                    if (snapshot.status === 200) readinessChecks++;
                } else if (command.code.includes('readyState: document.readyState')) {
                    data = { ...snapshot, challenge: snapshot.status === 403 };
                } else if (command.code.includes('fetch(targetUrl,')) {
                    assert.ok(command.code.includes(target.url));
                    data = { status: 200, finalUrl: target.url, html: articleHtml };
                }
                break;
            default:
                assert.fail(`Unexpected browser action ${command.action}`);
        }
        return Response.json({ ok: true, page: pageId, data });
    });
    const cleaned = [];
    const workspaces = { cleanup: origin => cleaned.push(origin) };
    let retry;
    const sessions = createRemoteVerificationSessions({
        openTab: (target, requestId, signal) => openOpenCliVerificationTab(target, requestId, signal, workspaces),
        cooldown: articleSourceCooldown,
        progress: { clearArticleVerification: () => {
            assert.equal(readinessChecks, 2);
            retry = withArticleFetchLane('p0', () => runOpenCliBrowserFetch(target.url));
        } }
    });
    const failed = assert.rejects(withArticleFetchLane('p0', () => runOpenCliBrowserFetch(target.url)),
        /navigation did not become usable: Just a moment/);
    await directStarted.promise;
    const opening = sessions.prepare({ ...target, requestId: 'request', sessionId: 'session' });
    opening.catch(() => {});
    await new Promise(resolve => setImmediate(resolve));
    const waitedForFetch = getOpenCliResourceState().pendingFetches === 2 && !calls.some(call => call.op === 'select');
    finishDirect.resolve();
    await failed;
    assert.equal(waitedForFetch, true);
    assert.ok((await articleSourceCooldown.inspect(target.url)).remainingMs > 0);
    const id = await opening;
    assert.ok(id);
    assert.deepEqual(calls.filter(call => call.op === 'select').map(call => call.page), [pageId]);
    const viewer = 'test-viewer';
    t.after(() => releaseOpenCliBrowserOriginLease(target.url, viewer));
    assert.equal((await acquireOpenCliBrowserOriginLease(target.url, viewer)).ready, false);
    snapshot = { ...usable, url: target.origin + '/' };
    assert.deepEqual(await sessions.close(id, 'session'), { verificationCleared: true });
    assert.equal(await retry, articleHtml);
    assert.equal((await acquireOpenCliBrowserOriginLease(target.url, viewer)).ready, true);
    assert.equal((await articleSourceCooldown.inspect(target.url)).remainingMs, 0);
    assert.deepEqual(cleaned, [target.origin]);
    assert.equal(calls.filter(call => call.action === 'direct').length, 1);
    assert.equal(navigations, 1);
});

test('verification expiry releases an exact-page read waiting on the same shared tab', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const origin = 'https://publisher.test';
    const url = origin + '/article';
    const pageId = 'publisher-shared';
    const calls = [];
    let snapshot = { ...usable, url: origin + '/other' };
    t.mock.method(globalThis, 'fetch', async (request, init) => {
        assert.equal(request, 'http://127.0.0.1:19825/command');
        const command = JSON.parse(init.body);
        assert.equal(command.session, 'rss-browser-fetch-publisher-test');
        calls.push([command.action, command.op || command.page || command.url || command.code, command.page]);
        if (command.action === 'exec') return Response.json({ ok: true, page: pageId, data: snapshot });
        return Response.json({ ok: true, page: pageId });
    });
    const ticket = { origin, url, requestId: 'request', sessionId: 'session' };
    const sessions = createRemoteVerificationSessions({
        openTab: openOpenCliVerificationTab,
        maxMs: 1000,
        progress: { articleFetchProgress: new Map([[ticket.requestId, { requiresHumanVerification: true }]]) }
    });
    t.after(() => sessions.closeAll('test cleanup'));
    const id = await sessions.prepare(ticket);
    const viewerTicket = { ...ticket, verificationId: id };
    const session = sessions.canAttach(viewerTicket);
    assert.ok(session);
    snapshot = { ...challenged, url };
    const viewerCloses = [];
    const bridge = { attach: () => reason => viewerCloses.push(reason) };
    sessions.attach({}, viewerTicket, bridge, session);
    const reads = [];
    const child = Object.assign(new EventEmitter(), {
        connected: true, stdout: new EventEmitter(), stderr: new EventEmitter(),
        send(job) {
            assert.equal(job.type, 'read');
            reads.push([job.kwargs.url, job.target]);
            queueMicrotask(() => child.emit('message', {
                type: 'result', jobId: job.jobId, stdout: 'Article markdown', ok: true, target: pageId
            }));
        }
    });
    const fork = t.mock.method(childProcess, 'fork', () => child);
    syncBuiltinESMExports();
    t.after(() => {
        child.emit('close', 0);
        fork.mock.restore();
        syncBuiltinESMExports();
    });
    const article = runOpenCliReader({ url });
    t.mock.timers.tick(999);
    sessions.attach({}, viewerTicket, bridge, session);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fork.mock.callCount(), 0);
    assert.equal(sessions.status(id, ticket.sessionId).active, true);
    t.mock.timers.tick(1);
    assert.ok(session.ending, 'verification should expire even after reconnect');
    assert.deepEqual(await session.ending, { verificationCleared: false });
    assert.equal(sessions.status(id, ticket.sessionId).active, false);
    assert.deepEqual(viewerCloses, ['Remote verification time limit']);
    assert.equal((await article).stdout, 'Article markdown');
    await runOpenCliReader({ url: origin + '/another-article' });
    assert.equal(fork.mock.callCount(), 1);
    assert.deepEqual(reads, [[url, pageId], [origin + '/another-article', pageId]]);
    assert.deepEqual(calls, [
        ['exec', 'location.href', undefined],
        ['exec', pageId, pageId],
        ['navigate', url, undefined],
        ['tabs', 'select', pageId],
        ['exec', pageId, pageId]
    ]);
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

test('clearance cleanup closes only tracked workspaces for the verified origin', async t => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'rss-verification-'));
    t.after(() => rm(dataDir, { force: true, recursive: true }));
    const closed = [];
    const workspaces = createOpenCliVerificationWorkspaces(dataDir, {
        resolveContext: options => options.preferredContextId,
        send: async ({ contextId }, action, params) => {
            if (action === 'close-window') closed.push(contextId);
            if (params.op === 'list') return { data: [{
                url: contextId === 'old-voz-profile' ? challenged.url : 'https://another.test/article'
            }] };
            return {};
        }
    });
    await workspaces.createPage({ preferredContextId: 'old-voz-profile' });
    await workspaces.createPage({ preferredContextId: 'other-profile' });
    await workspaces.cleanup(target.origin);
    assert.deepEqual(closed, ['old-voz-profile']);
    assert.equal((await readdir(path.join(dataDir, 'remote-verification-workspaces'))).length, 1);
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
