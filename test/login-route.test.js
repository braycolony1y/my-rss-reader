import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createLoginBackoff } from '../src/auth/login-backoff.js';
import { createSessionAuth } from '../src/auth/session.js';
import { createHttpApp } from '../src/http.js';
import { registerDiagnosticRoutes } from '../src/routes/diagnostic-routes.js';

async function fixture(t, legacyMode) {
    let timestamp = 1000;
    const now = () => timestamp;
    const { app } = createHttpApp();
    app.locals.sessionAuth = createSessionAuth({ secret: 'test-secret', password: 'actual password', legacyMode, now });
    registerDiagnosticRoutes({ app, now, allowedOrigins: 'https://reader.example' });
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise(resolve => server.close(resolve)));
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    return {
        base,
        request: (route, options) => fetch(base + '/api/' + route, options),
        login: (password, ip = '192.0.2.1', Cookie = '') => fetch(base + '/api/login', {
            method: 'POST',
            body: JSON.stringify({ password }),
            headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, 'X-Forwarded-Proto': 'https', Cookie },
        }),
        advance: ms => { timestamp += ms; }
    };
}

function signedCookie(response) {
    return response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
}

test('login sets signed session and device cookies, and logout clears only the session and hint', async t => {
    const { base, request, login } = await fixture(t, 'allow');
    const loggedOut = await request('session');
    assert.deepEqual(await loggedOut.json(), { authenticated: false, legacy: false });
    assert.deepEqual(await (await request('session', { headers: { Cookie: 'auth=true' } })).json(), { authenticated: true, legacy: true });
    const denied = await login('wrong password');
    assert.equal(denied.status, 401);
    assert.deepEqual(denied.headers.getSetCookie(), []);
    const signedIn = await login('actual password');
    assert.equal(signedIn.status, 200);
    const cookies = signedIn.headers.getSetCookie();
    assert.equal(cookies.length, 3);
    assert.match(cookies[0], /^rss_session=v2\./);
    assert.match(cookies[0], /HttpOnly/);
    assert.match(cookies[0], /Secure/);
    assert.match(cookies[0], /SameSite=Lax/);
    assert.match(cookies[1], /^auth=true;/);
    assert.doesNotMatch(cookies[1], /HttpOnly/);
    assert.match(cookies[2], /^rss_device=v1\.[A-Za-z0-9_-]{43}\.\d+\.[A-Za-z0-9_-]{43};/);
    assert.match(cookies[2], /; Max-Age=31536000; Path=\/api\/login;/);
    assert.match(cookies[2], /; HttpOnly; Secure; SameSite=Lax$/);
    const headers = { Cookie: signedCookie(signedIn), 'X-Forwarded-Proto': 'https' };
    const other = signedCookie(await login('actual password'));
    assert.deepEqual(await (await request('session', { headers })).json(), { authenticated: true, legacy: false });
    for (const route of ['logout', 'logout-everywhere']) {
        assert.equal((await request(route, { method: 'POST', headers })).status, 403);
        assert.equal((await request(route, { method: 'POST', headers: { ...headers, Origin: base } })).status, 403);
        for (const Cookie of ['', 'auth=true']) {
            const denied = await request(route, { method: 'POST', headers: { Cookie, Origin: base } });
            assert.equal(denied.status, 401);
            assert.equal((await denied.json()).code, 'SESSION_REQUIRED');
        }
    }
    const logout = await request('logout', { method: 'POST', headers: { ...headers, Origin: base.replace('http:', 'https:') } });
    assert.deepEqual(await logout.json(), { ok: true });
    const cleared = logout.headers.getSetCookie();
    assert.equal(cleared.length, 2);
    assert.match(cleared[0], /^rss_session=; Path=\/; Expires=Thu, 01 Jan 1970.*HttpOnly; Secure; SameSite=Lax$/);
    assert.match(cleared[1], /^auth=; Path=\/; Expires=Thu, 01 Jan 1970.*Secure; SameSite=Lax$/);
    assert.equal((await request('resources', { headers })).status, 401);
    assert.equal((await request('resources', { headers: { Cookie: other } })).status, 200);
});

test('logout everywhere accepts an allowed origin, invalidates every signed session and permits a fresh sign-in', async t => {
    const { request, login } = await fixture(t);
    const first = signedCookie(await login('actual password'));
    const second = signedCookie(await login('actual password'));
    const result = await request('logout-everywhere', { method: 'POST', headers: { Cookie: first, Origin: 'https://reader.example' } });
    assert.deepEqual(await result.json(), { ok: true });
    assert.equal(result.headers.getSetCookie().length, 2);
    for (const Cookie of [first, second]) {
        assert.deepEqual(await (await request('session', { headers: { Cookie } })).json(), { authenticated: false, legacy: false });
    }
    const fresh = signedCookie(await login('actual password'));
    assert.equal((await request('resources', { headers: { Cookie: fresh } })).status, 200);
});

test('login backoff starts at failure five, doubles to 15 minutes and is per IP', async t => {
    const { login, advance, request } = await fixture(t, 'off');
    assert.deepEqual(await (await request('session', { headers: { Cookie: 'auth=true' } })).json(), { authenticated: false, legacy: false });
    for (let failure = 1; failure < 5; failure++) assert.equal((await login('wrong')).status, 401);
    for (const delay of [30, 60, 120, 240, 480, 900, 900]) {
        const delayed = await login('wrong');
        assert.equal(delayed.status, 429);
        assert.equal(delayed.headers.get('retry-after'), String(delay));
        assert.equal((await login('actual password')).status, 429);
        assert.equal((await login('actual password', '192.0.2.2')).status, 200);
        advance(delay * 1000);
    }
    assert.equal((await login('actual password')).status, 200);
    assert.equal((await login('wrong')).status, 401);
});

test('IPv6 backoff is shared across a /64 and mapped IPv4 shares the IPv4 entry', async t => {
    const { login } = await fixture(t);
    for (const ip of ['2001:db8::1', '2001:0db8:0000:0000::f', '2001:db8:0:0:abcd::99', '2001:db8::ffff']) {
        assert.equal((await login('wrong', ip)).status, 401);
    }
    assert.equal((await login('wrong', '2001:db8::2')).status, 429);
    assert.equal((await login('actual password', '2001:db8::3')).status, 429);
    assert.equal((await login('actual password', '2001:db8:0:1::3')).status, 200);
    for (const ip of ['192.0.2.2', '::ffff:192.0.2.2', '::FFFF:c000:0202', '192.0.2.2']) {
        assert.equal((await login('wrong', ip)).status, 401);
    }
    assert.equal((await login('wrong', '::ffff:c000:202')).status, 429);
    assert.equal((await login('actual password', '192.0.2.2')).status, 429);
});

test('distributed failures share a sliding ten-minute budget and block correct passwords during cooldown', async t => {
    const { login, advance } = await fixture(t);
    assert.equal((await login('wrong', '192.0.2.100')).status, 401);
    advance(1000);
    for (let index = 1; index <= 19; index++) assert.equal((await login('wrong', `192.0.2.${index}`)).status, 401);
    advance(599000);
    assert.equal((await login('wrong', '192.0.2.20')).status, 401);
    assert.equal((await login('actual password', '192.0.2.101')).status, 200);
    const blocked = await login('wrong', '192.0.2.21');
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get('retry-after'), '600');
    advance(599000);
    const correct = await login('actual password', '192.0.2.102');
    assert.equal(correct.status, 429);
    assert.equal(correct.headers.get('retry-after'), '1');
    advance(1000);
    assert.equal((await login('actual password', '192.0.2.102')).status, 200);
});

test('a trusted device can sign in after sign-out everywhere during global cooldown, with both backoffs enforced', async t => {
    const { login, request, advance } = await fixture(t, 'off');
    const signedIn = await login('actual password');
    const device = signedIn.headers.getSetCookie()[2].split(';')[0];
    const result = await request('logout-everywhere', { method: 'POST', headers: {
        Cookie: signedCookie(signedIn), Origin: 'https://reader.example'
    } });
    assert.equal(result.status, 200);
    assert.equal(result.headers.getSetCookie().some(cookie => cookie.startsWith('rss_device=')), false);
    assert.deepEqual(await (await request('session', { headers: { Cookie: device } })).json(),
        { authenticated: false, legacy: false });

    for (let i = 0; i < 20; i++) assert.equal((await login('wrong', `192.0.2.${10 + i % 5}`)).status, 401);
    assert.equal((await login('wrong', '192.0.2.10')).headers.get('retry-after'), '600');
    for (const cookie of ['', device + 'x', device.slice(0, -1) + (device.endsWith('A') ? 'B' : 'A')]) {
        const blocked = await login('actual password', '192.0.2.30', cookie);
        assert.equal(blocked.status, 429);
        assert.equal(blocked.headers.get('retry-after'), '600');
    }
    const ipBlocked = await login('actual password', '192.0.2.10', device);
    assert.equal(ipBlocked.status, 429);
    assert.equal(ipBlocked.headers.get('retry-after'), '30');

    const accepted = await login('actual password', '192.0.2.30', device);
    assert.equal(accepted.status, 200);
    const renewed = accepted.headers.getSetCookie()[2].split(';')[0];
    assert.equal(renewed.split('.')[1], device.split('.')[1]);

    for (let i = 0; i < 4; i++) assert.equal((await login('wrong', `192.0.2.${31 + i}`, renewed)).status, 401);
    for (const delay of [30, 60, 120]) {
        const deviceBlocked = await login('wrong', '192.0.2.35', renewed);
        assert.equal(deviceBlocked.status, 429);
        assert.equal(deviceBlocked.headers.get('retry-after'), String(delay));
        const anotherIp = await login('actual password', '192.0.2.36', renewed);
        assert.equal(anotherIp.status, 429);
        assert.equal(anotherIp.headers.get('retry-after'), String(delay));
        advance(delay * 1000);
    }
    assert.equal((await login('actual password', '192.0.2.36', renewed)).status, 200);
    assert.equal((await login('wrong', '192.0.2.36', renewed)).status, 401);
    advance(390_000);
    assert.equal((await login('actual password', '192.0.2.36')).status, 200);
});

test('the per-client map evicts its oldest entry at capacity', () => {
    const { attempt } = createLoginBackoff({ maxClients: 2 });
    const fail = () => false;
    for (const ip of ['A', 'B']) {
        for (let index = 0; index < 4; index++) assert.deepEqual(attempt(ip, fail), { accepted: false });
    }
    attempt('C', fail);
    assert.ok(attempt('B', fail).retryAfter);
    assert.deepEqual(attempt('A', fail), { accepted: false });
});
