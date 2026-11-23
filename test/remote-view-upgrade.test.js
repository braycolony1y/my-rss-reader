import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createSessionAuth } from '../src/auth/session.js';
import { createArticleProgress } from '../src/articles/progress.js';
import { createHttpApp } from '../src/http.js';
import { createRemoteViewTickets } from '../src/remote-view/tickets.js';
import { createRemoteViewUpgrade, REMOTE_VIEW_WS_PATH } from '../src/remote-view/upgrade.js';
import { isRemoteVerificationPending, registerRemoteViewRoutes } from '../src/routes/remote-view-routes.js';

async function fixture(t, enabled = true) {
    const { app } = createHttpApp();
    const auth = createSessionAuth({ secret: 'test secret', password: 'password' });
    app.locals.sessionAuth = auth;
    let timestamp = 0;
    const tickets = createRemoteViewTickets({ ttlMs: 30, now: () => timestamp });
    const progress = createArticleProgress();
    const connections = new Set();
    const reveals = [];
    const bridge = {
        available: () => true,
        status: () => ({ active: connections.size > 0 }),
        attach(ws) {
            connections.add(ws);
            ws.once('close', () => connections.delete(ws));
            ws.on('message', (bytes, binary) => ws.send(bytes, { binary }));
        }
    };
    const allowedOrigins = 'https://reader.example, https://other.example';
    app.post('/login', (req, res) => { auth.issue(res, req); res.sendStatus(200); });
    registerRemoteViewRoutes({
        app, tickets, progress, bridge, enabled, allowedOrigins,
        revealVerification: (...args) => reveals.push(args)
    });
    const server = app.listen(0, '127.0.0.1');
    server.on('upgrade', createRemoteViewUpgrade({
        auth, tickets, bridge, enabled, allowedOrigins, trustProxy: app.get('trust proxy fn'),
        isPending: id => isRemoteVerificationPending(progress.articleFetchProgress.get(id))
    }));
    t.after(() => {
        for (const ws of connections) ws.terminate();
        return new Promise(resolve => server.close(resolve));
    });
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    const request = (route, options) => fetch(origin + route, options);
    const signin = async () => (await request('/login', { method: 'POST' })).headers.getSetCookie()[0].split(';')[0];
    const cookie = await signin();
    const verificationUrl = 'https://publisher.example/article';
    progress.updateArticleFetchProgress('reading', 'verification', 'Waiting', { requiresHumanVerification: true, verificationUrl });
    function connect({ ticket, cookies = cookie, from = origin, pathname = REMOTE_VIEW_WS_PATH, headers = {} } = {}) {
        return new WebSocket(origin.replace('http:', 'ws:') + pathname + '?ticket=' + ticket, ['binary'],
            { origin: from, headers: { ...(cookies ? { Cookie: cookies } : {}), ...headers } });
    }
    const issue = (cookies = cookie) => request('/api/remote-view/ticket', {
        method: 'POST', headers: { Cookie: cookies, Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: 'reading', viewOnly: true })
    });
    return { origin, request, signin, cookie, connect, issue, progress, reveals, verificationUrl, advance: () => { timestamp += 30; } };
}

async function refused(ws, message) {
    const [error] = await once(ws, 'error');
    assert.match(error.message, message);
}

test('upgrade rejects anonymous, legacy, bad origin, wrong path and cross-session tickets', async t => {
    const { issue, signin, connect, reveals, verificationUrl } = await fixture(t);
    assert.deepEqual(reveals, [], 'pending verification alone must not reveal the tab');
    const issued = await issue();
    assert.equal(issued.status, 200);
    const { ticket, wsPath, expiresAt } = await issued.json();
    assert.equal(wsPath, REMOTE_VIEW_WS_PATH);
    assert.equal(expiresAt, 30);
    assert.deepEqual(reveals, [[verificationUrl, 'reading']]);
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
    const { issue, connect, progress, origin, advance } = await fixture(t);
    const { ticket: expired } = await (await issue()).json();
    advance();
    await refused(connect({ ticket: expired }), /403/);
    const { ticket } = await (await issue()).json();
    const ws = connect({ ticket, from: origin.replace('http:', 'https:'), headers: { 'X-Forwarded-Proto': 'https' } });
    await once(ws, 'open');
    ws.close();
    await once(ws, 'close');
    const { ticket: ended } = await (await issue()).json();
    progress.finishArticleFetchProgress('reading', 'Finished');
    await refused(connect({ ticket: ended }), /403/);
    assert.equal((await issue()).status, 409);

    const disabled = await fixture(t, false);
    assert.equal((await disabled.issue()).status, 404);
    await refused(disabled.connect({ ticket: 'anything' }), /404/);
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
