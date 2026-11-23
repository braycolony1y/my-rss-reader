import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createSessionAuth } from '../src/auth/session.js';
import { createArticleProgress } from '../src/articles/progress.js';
import { createHttpApp } from '../src/http.js';
import { createRemoteViewTickets } from '../src/remote-view/tickets.js';
import { createRemoteViewUpgrade, REMOTE_VIEW_WS_PATH } from '../src/remote-view/upgrade.js';
import { registerRemoteViewRoutes } from '../src/routes/remote-view-routes.js';
import { createRemoteVerificationSessions } from '../src/remote-view/verification-sessions.js';
import { createPublisherVerificationRecords, VERIFICATION_RECORD_MS } from '../src/articles/publisher-verification.js';
import { createSourceCooldown } from '../src/articles/source-cooldown.js';

async function fixture(t, enabled = true, options = {}) {
    const { app } = createHttpApp();
    const auth = createSessionAuth({ secret: 'test secret', password: 'password' });
    app.locals.sessionAuth = auth;
    let timestamp = 0;
    const tickets = createRemoteViewTickets({ ttlMs: 30, now: () => timestamp });
    const progress = createArticleProgress();
    const records = createPublisherVerificationRecords({ now: () => timestamp });
    const cooldown = createSourceCooldown({ now: () => timestamp, baseMs: 2 * VERIFICATION_RECORD_MS });
    const persisted = {};
    await cooldown.initialize({
        get: key => structuredClone(persisted[key]), put: (key, raw) => { persisted[key] = JSON.parse(raw); }
    });
    const connections = new Set();
    const reveals = [];
    let cleared = false;
    let tabCloses = 0;
    const logged = [];
    const verification = createRemoteVerificationSessions({
        progress, records, cooldown: options.cooldown || cooldown, pollMs: 20, graceMs: 150,
        prepareMs: options.prepareMs,
        logger: { info: message => logged.push(message), warn: message => logged.push(message) },
        openTab(target, requestId, signal) {
            reveals.push([target, requestId]);
            return options.openTab ? options.openTab(target, requestId, signal) : {
                check: async () => cleared, close: async () => { tabCloses++; }, challengeObserved: true
            };
        }
    });
    const bridge = {
        available: () => true,
        status: () => ({ active: connections.size > 0 }),
        attach(ws, _ticket, onClose) {
            connections.add(ws);
            ws.once('close', () => { connections.delete(ws); onClose(); });
            ws.on('message', (bytes, binary) => ws.send(bytes, { binary }));
            return reason => ws.close(1000, reason);
        }
    };
    const allowedOrigins = 'https://reader.example, https://other.example';
    app.post('/login', (req, res) => { auth.issue(res, req); res.sendStatus(200); });
    registerRemoteViewRoutes({
        app, tickets, progress, bridge, enabled, allowedOrigins, verification
    });
    const server = app.listen(0, '127.0.0.1');
    server.on('upgrade', createRemoteViewUpgrade({
        auth, tickets, bridge, enabled, allowedOrigins, trustProxy: app.get('trust proxy fn'), verification
    }));
    t.after(async () => {
        await verification.closeAll('Test complete');
        for (const ws of connections) ws.terminate();
        await new Promise(resolve => server.close(resolve));
    });
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    const request = (route, options) => fetch(origin + route, options);
    const signin = async () => (await request('/login', { method: 'POST' })).headers.getSetCookie()[0].split(';')[0];
    const cookie = await signin();
    const verificationUrl = 'https://publisher.example/article';
    const publisherOrigin = new URL(verificationUrl).origin;
    progress.updateArticleFetchProgress('reading', 'verification', 'Waiting', {
        articleUrl: verificationUrl, requiresHumanVerification: true, verificationUrl
    });
    function connect({ ticket, cookies = cookie, from = origin, pathname = REMOTE_VIEW_WS_PATH, headers = {} } = {}) {
        return new WebSocket(origin.replace('http:', 'ws:') + pathname + '?ticket=' + ticket, ['binary'],
            { origin: from, headers: { ...(cookies ? { Cookie: cookies } : {}), ...headers } });
    }
    const issue = (cookies = cookie, body = {}) => request('/api/remote-view/ticket', {
        method: 'POST', headers: { Cookie: cookies, Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: 'reading', viewOnly: true, ...body })
    });
    const status = verificationId => request('/api/remote-view/status?' + new URLSearchParams({ verificationId }), { headers: { Cookie: cookie } });
    const close = verificationId => request('/api/remote-view/close', {
        method: 'POST', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ verificationId })
    });
    const failFetch = () => progress.finishArticleFetchProgress('reading', 'Publisher verification required.', {
        failed: true, publisherVerification: { origin: publisherOrigin, url: verificationUrl, remoteEligible: true }
    });
    return {
        origin, request, signin, cookie, connect, issue, progress, reveals, verificationUrl, publisherOrigin,
        records, cooldown, persisted, status, close, failFetch, verification, logged,
        advance: (ms = 30) => { timestamp += ms; }, solve: () => { cleared = true; }, tabCloses: () => tabCloses
    };
}

async function refused(ws, message) {
    const [error] = await once(ws, 'error');
    assert.match(error.message, message);
}

test('upgrade rejects anonymous, legacy, bad origin, wrong path and cross-session tickets', async t => {
    const { issue, signin, connect, reveals, verificationUrl, publisherOrigin } = await fixture(t);
    assert.deepEqual(reveals, [], 'pending verification alone must not reveal the tab');
    const issued = await issue();
    assert.equal(issued.status, 200);
    const { ticket, wsPath, expiresAt } = await issued.json();
    assert.equal(wsPath, REMOTE_VIEW_WS_PATH);
    assert.equal(expiresAt, 30);
    assert.deepEqual(reveals, [[{ origin: publisherOrigin, url: verificationUrl }, 'reading']]);
    await refused(connect({ ticket, cookies: '' }), /401/);
    await refused(connect({ ticket, cookies: 'auth=true' }), /401/);
    await refused(connect({ ticket, from: 'https://untrusted.example' }), /403/);
    await refused(connect({ ticket, from: '' }), /403/);
    await refused(connect({ ticket, pathname: REMOTE_VIEW_WS_PATH + '/' }), /socket hang up/);
    await refused(connect({ ticket, cookies: await signin() }), /403/);

    const ws = connect({ ticket, from: 'https://other.example' });
    await once(ws, 'open');
    assert.equal(ws.protocol, 'binary');
    assert.equal(ws.extensions, '');
    const echo = once(ws, 'message');
    ws.send(Buffer.from('binary echo'));
    const [bytes, binary] = await echo;
    assert.equal(binary, true);
    assert.equal(bytes.toString(), 'binary echo');
    await refused(connect({ ticket }), /403/);
    ws.close();
    await once(ws, 'close');
});

test('upgrade checks expiry, current progress, forwarded HTTPS, and feature flag', async t => {
    const { issue, close, connect, progress, origin, advance } = await fixture(t);
    const { ticket: expired } = await (await issue()).json();
    advance();
    await refused(connect({ ticket: expired }), /403/);
    const { ticket, verificationId } = await (await issue()).json();
    const ws = connect({ ticket, from: origin.replace('http:', 'https:'), headers: { 'X-Forwarded-Proto': 'https' } });
    await once(ws, 'open');
    ws.close();
    await once(ws, 'close');
    await close(verificationId);
    const { ticket: ended } = await (await issue()).json();
    progress.finishArticleFetchProgress('reading', 'Finished');
    await refused(connect({ ticket: ended }), /403/);
    assert.equal((await issue()).status, 409);

    const disabled = await fixture(t, false);
    assert.equal((await disabled.issue()).status, 404);
    await refused(disabled.connect({ ticket: 'anything' }), /404/);
});

test('failed articles can use a recorded challenge or active pause, with the ticket URL bound to progress', async t => {
    const f = await fixture(t);
    f.failFetch();
    const missing = await f.issue();
    assert.equal(missing.status, 409);
    assert.match((await missing.json()).error, /no current publisher verification/);
    f.records.record(f.verificationUrl, 'opencli-navigation');
    assert.equal((await f.issue('auth=true')).status, 401);
    assert.equal((await f.issue(undefined, { url: f.verificationUrl + '/different' })).status, 409);
    assert.equal((await f.issue(undefined, { url: 'https://other.example/article' })).status, 409);
    const response = await f.issue(undefined, { url: f.verificationUrl });
    assert.equal(response.status, 200);
    const { ticket, verificationId } = await response.json();
    const ws = f.connect({ ticket });
    await once(ws, 'open');
    assert.equal((await f.close(verificationId)).status, 200);
    f.advance(VERIFICATION_RECORD_MS);
    assert.equal((await f.issue()).status, 409);
    await f.cooldown.record(f.verificationUrl, new Error('HTTP 403'));
    assert.equal((await f.issue()).status, 200);
});

test('ticket targets must share the article host or its registrable domain', async t => {
    const f = await fixture(t);
    const cases = [
        ['https://voz.vn/article', 'https://voz.vn/challenge', 200],
        ['https://www.voz.vn/article', 'https://m.voz.vn/challenge', 200],
        ['https://www.dantri.com.vn/article', 'https://amp.dantri.com.vn/challenge', 200],
        ['https://bbc.co.uk/article', 'https://www.bbc.co.uk/challenge', 200],
        ['https://dantri.com.vn/article', 'https://other.com.vn/challenge', 409],
        ['https://bbc.co.uk/article', 'https://other.co.uk/challenge', 409],
        ['https://other.co.uk/article', 'https://co.uk/challenge', 409],
        ['http://127.0.0.1/article', 'http://192.0.0.1/challenge', 409],
        ['https://voz.vn/article', 'https://voz.vn.other.test/challenge', 409],
        ['https://voz.vn/article', 'https://other.test/challenge', 409]
    ];
    for (const [articleUrl, verificationUrl, status] of cases) {
        f.progress.updateArticleFetchProgress('reading', 'verification', 'Waiting', {
            articleUrl, requiresHumanVerification: true, verificationUrl
        });
        const response = await f.issue(undefined, { url: verificationUrl });
        assert.equal(response.status, status, verificationUrl);
        if (response.ok) await f.close((await response.json()).verificationId);
    }
    assert.equal(f.reveals.length, 4);
});

test('a hung preparation returns 503, releases the slot, and closes a tab arriving after the deadline', async t => {
    let attempts = 0;
    let finishOpening;
    let signal;
    const f = await fixture(t, true, {
        prepareMs: 60,
        openTab(_target, _requestId, preparation) {
            if (++attempts === 1) {
                signal = preparation;
                return new Promise(resolve => { finishOpening = resolve; });
            }
            return { check: async () => false, close: async () => {} };
        }
    });
    const timedOut = await f.issue();
    assert.equal(timedOut.status, 503);
    assert.match((await timedOut.json()).error, /Timed out preparing the reader’s browser/);
    assert.equal(signal.aborted, true);
    assert.equal((await f.issue()).status, 200);
    const closed = new Promise(resolve => finishOpening({ close: resolve }));
    await closed;
    assert.equal(attempts, 2);
});

test('reconnect waits for the closing session to release its tab', async t => {
    let beginClosing;
    let finishClosing;
    let attempts = 0;
    const closing = new Promise(resolve => { beginClosing = resolve; });
    const f = await fixture(t, true, {
        openTab() {
            const first = ++attempts === 1;
            return { check: async () => false, async close() {
                if (first) await new Promise(resolve => { finishClosing = resolve; beginClosing(); });
            } };
        }
    });
    const { verificationId: first } = await (await f.issue()).json();
    const close = f.close(first);
    await closing;
    let finished = false;
    const reconnect = f.issue().finally(() => { finished = true; });
    try {
        await new Promise(resolve => setTimeout(resolve, 40));
        assert.equal(finished, false);
        assert.equal(attempts, 1);
    } finally {
        finishClosing();
    }
    assert.equal((await close).status, 200);
    const response = await reconnect;
    assert.equal(response.status, 200);
    assert.notEqual((await response.json()).verificationId, first);
    assert.equal((await (await f.status(first)).json()).session.active, false);
});

test('attach rejects a validated session that ended before the upgrade callback', async t => {
    const f = await fixture(t);
    const { verificationId } = await (await f.issue()).json();
    const ticket = { verificationId, requestId: 'reading', origin: f.publisherOrigin, url: f.verificationUrl };
    // Capture a real verification object using a test-only app login session ID.
    const direct = { ...ticket, sessionId: 'fixture-session' };
    await f.close(verificationId);
    direct.verificationId = await f.verification.prepare(direct);
    const validated = f.verification.canAttach(direct);
    assert.equal(validated.id, direct.verificationId);
    assert.equal(f.verification.canAttach({ ...direct, requestId: 'other' }), null);
    await f.verification.close(direct.verificationId, direct.sessionId);
    const fresh = { ...direct, verificationId: await f.verification.prepare(direct) };
    const closes = [];
    f.verification.attach({ close: (...args) => closes.push(args) }, direct, {
        attach: () => assert.fail('must not attach the newly current session')
    }, validated);
    assert.deepEqual(closes, [[1008, 'Remote verification ended']]);
    assert.equal(f.verification.canAttach(fresh).id, fresh.verificationId);
});

test('tab polling clears verification, persists recovery, and closes the view after a grace period', async t => {
    const f = await fixture(t);
    f.failFetch();
    f.records.record(f.verificationUrl, 'opencli-profile');
    const unrelated = 'https://another.test/article';
    await f.cooldown.record(f.verificationUrl, new Error('HTTP 403'));
    await f.cooldown.record(unrelated, new Error('HTTP 403'));
    assert.ok((await f.cooldown.inspect(f.verificationUrl)).remainingMs > 0);
    const { ticket, verificationId } = await (await f.issue()).json();
    const ws = f.connect({ ticket });
    const closed = once(ws, 'close');
    await once(ws, 'open');
    const progressCleared = new Promise(resolve => {
        const unsubscribe = f.progress.onArticleProgress((id, state) => {
            if (id === 'reading' && state.verificationCleared) { unsubscribe(); resolve(state); }
        });
    });
    f.solve();
    const state = await progressCleared;
    assert.equal(state.stage, 'complete');
    assert.equal(state.publisherVerification, null);
    assert.equal(state.verificationCleared, true);
    assert.equal(f.records.get(f.publisherOrigin), undefined);
    assert.equal(await f.cooldown.run(f.verificationUrl, () => 'background resumed'), 'background resumed');
    assert.ok((await f.cooldown.inspect(unrelated)).remainingMs > 0);
    assert.deepEqual(Object.keys(f.persisted.publisherVerificationCooldowns), ['another.test']);
    const status = await (await f.status(verificationId)).json();
    assert.equal(status.verificationCleared, true);
    assert.equal(status.session.active, true);
    const [, reason] = await closed;
    assert.match(reason.toString(), /verification cleared/);
    await f.close(verificationId);
    assert.equal(f.tabCloses(), 1);
    const ended = await (await f.status(verificationId)).json();
    assert.equal(ended.verificationCleared, true);
    assert.equal(ended.session.active, false);
    assert.match(f.logged.at(-1), /challengeObserved=true, cleared=true/);
    assert.equal((await f.issue()).status, 409);
});

test('manual Close performs a final clearance check and returns the result', async t => {
    const f = await fixture(t);
    f.failFetch();
    f.records.record(f.verificationUrl, 'opencli-fetch');
    await f.cooldown.record(f.verificationUrl, new Error('HTTP 403'));
    const { ticket, verificationId } = await (await f.issue()).json();
    const ws = f.connect({ ticket });
    await once(ws, 'open');
    f.solve();
    assert.deepEqual(await (await f.close(verificationId)).json(), { verificationCleared: true });
    assert.equal(f.tabCloses(), 1);
    assert.equal(f.progress.articleFetchProgress.get('reading').verificationCleared, true);
    assert.equal((await f.cooldown.inspect(f.verificationUrl)).remainingMs, 0);
});

test('cooldown inspection follows a usable-page check, and a valid cookie clears the pause', async t => {
    const checks = [];
    let usable = false;
    const f = await fixture(t, true, {
        cooldown: {
            inspect: async () => { checks.push('inspect'); return { remainingMs: 10, strikes: 1, lastBlockedAt: 1 }; },
            reset: async () => { checks.push('reset'); return true; }
        },
        openTab: () => ({
            check: async () => { checks.push('check'); return usable; },
            close: async () => {},
            challengeObserved: true
        })
    });
    const { verificationId: blocked } = await (await f.issue()).json();
    assert.deepEqual(await (await f.close(blocked)).json(), { verificationCleared: false });
    assert.deepEqual(checks, ['check']);
    usable = true;
    const { verificationId: ready } = await (await f.issue()).json();
    assert.deepEqual(await (await f.close(ready)).json(), { verificationCleared: true });
    assert.deepEqual(checks, ['check', 'check', 'check', 'inspect', 'reset']);
    assert.match(f.logged.at(-1), /challengeObserved=true, cleared=true/);
});

test('remote routes reject legacy ticket and asset requests, gate Origin, and limit assets to noVNC modules', async t => {
    const { issue, request, cookie } = await fixture(t);
    const legacy = await issue('auth=true');
    assert.equal(legacy.status, 401);
    assert.equal((await legacy.json()).code, 'SESSION_REQUIRED');
    assert.equal((await request('/api/remote-view/ticket', { method: 'POST', headers: { Cookie: cookie } })).status, 403);
    assert.equal((await request('/vendor/novnc/core/rfb.js', { headers: { Cookie: 'auth=true' } })).status, 401);
    const headers = { Cookie: cookie };
    const module = await request('/vendor/novnc/core/rfb.js', { headers });
    assert.equal(module.status, 200);
    assert.match(module.headers.get('content-type'), /javascript/);
    assert.match(await module.text(), /export default class RFB/);
    assert.equal((await request('/vendor/novnc/vendor/pako/lib/zlib/inflate.js', { headers })).status, 200);
    for (const path of ['package.json', 'core/', 'docs/API.md', 'core/%2e%2e/package.json']) {
        assert.equal((await request('/vendor/novnc/' + path, { headers })).status, 404);
    }
    assert.equal((await request('/api/remote-view/status', { headers: { Cookie: 'auth=true' } })).status, 401);
    const status = await request('/api/remote-view/status', { headers });
    assert.deepEqual(await status.json(), { enabled: true, available: true, session: { active: false } });
});
