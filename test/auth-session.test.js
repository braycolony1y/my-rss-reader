import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSessionAuth, loadSessionAuth, loadSessionSecret } from '../src/auth/session.js';
import { authMiddleware, strictAuth } from '../src/middleware/auth.js';

const DAY = 86400000;
const config = { secret: 'test signing secret', password: 'password' };

function response(req) {
    return {
        req, cookies: new Map(),
        cookie(name, value, options) { this.cookies.set(name, { value, options }); },
        set() { return this; },
        status(code) { this.statusCode = code; return this; },
        send(body) { this.body = body; },
        json(body) { this.body = body; },
    };
}

test('signed cookie verifies, rejects tampering and expires at 30 days', () => {
    let timestamp = 1000;
    const auth = createSessionAuth({ ...config, now: () => timestamp });
    const req = { headers: {} };
    const res = response(req);
    const session = auth.issue(res, req);
    const { value, options } = res.cookies.get('rss_session');
    assert.match(value, /^v2\.[A-Za-z0-9_-]{43}\.\d+\.\d+\.[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(options, { path: '/', sameSite: 'lax', secure: false, httpOnly: true, maxAge: 30 * DAY });
    assert.equal(res.cookies.get('auth').value, 'true');
    assert.equal(res.cookies.get('auth').options.httpOnly, undefined);
    req.headers.cookie = 'rss_session=' + value;
    assert.deepEqual(auth.verify(req), session);
    assert.equal(createSessionAuth({ ...config, password: 'new password', now: () => timestamp }).verify(req), null);
    assert.equal(createSessionAuth({ ...config, secret: 'new secret', now: () => timestamp }).verify(req), null);
    req.headers.cookie += 'a';
    assert.equal(auth.verify(req), null);
    req.headers.cookie = 'rss_session=' + value.slice(0, -1) + (value.endsWith('A') ? 'B' : 'A');
    assert.equal(auth.verify(req), null);
    req.headers.cookie = 'rss_session=' + value.replace(/^v2/, 'v1');
    assert.equal(auth.verify(req), null);
    req.headers.cookie = 'rss_session=' + 'a'.repeat(8192);
    assert.equal(auth.verify(req), null);
    req.headers.cookie = 'rss_session=' + value;
    timestamp += 30 * DAY;
    assert.equal(auth.verify(req), null);
});

test('session and device tokens allow 300 seconds of future clock skew', () => {
    let timestamp = 1_000_000;
    const auth = createSessionAuth({ ...config, now: () => timestamp });
    const req = { headers: {} };
    const res = response(req);
    auth.issue(res, req);
    auth.issueDevice(res, req);
    req.headers.cookie = [...res.cookies].map(([name, { value }]) => name + '=' + value).join('; ');
    timestamp -= 300_000;
    assert.ok(auth.verify(req));
    assert.ok(auth.verifyDevice(req));
    timestamp -= 1000;
    assert.equal(auth.verify(req), null);
    assert.equal(auth.verifyDevice(req), null);
});

test('device signature and age are checked independently of session revocation', async () => {
    let timestamp = 1000;
    const auth = createSessionAuth({ ...config, now: () => timestamp });
    const req = { headers: {} };
    const res = response(req);
    const session = auth.issue(res, req);
    auth.issueDevice(res, req);
    const { value, options } = res.cookies.get('rss_device');
    assert.deepEqual(options, { path: '/api/login', sameSite: 'lax', secure: false, httpOnly: true, maxAge: 365 * DAY });
    const [, id] = value.split('.');
    req.headers.cookie = 'rss_device=' + value;
    assert.equal(auth.verifyDevice(req), id);
    assert.equal(auth.verify(req), null);
    await auth.revoke(session);
    await auth.revokeEverywhere(session);
    assert.equal(auth.verifyDevice(req), id);
    assert.equal(createSessionAuth({ ...config, now: () => timestamp, password: 'changed' }).verifyDevice(req), null);
    assert.equal(createSessionAuth({ ...config, now: () => timestamp, secret: 'changed' }).verifyDevice(req), null);
    for (const invalid of [value + 'x', value.slice(0, -1), value.slice(0, -1) + (value.endsWith('A') ? 'B' : 'A'),
        value.replace(/^v1/, 'v2'), 'x'.repeat(8192)]) {
        assert.equal(auth.verifyDevice({ headers: { cookie: 'rss_device=' + invalid } }), null);
    }
    timestamp += 365 * DAY - 1;
    assert.equal(auth.verifyDevice(req), id);
    timestamp++;
    assert.equal(auth.verifyDevice(req), null);
});

test('renews with the same session ID below 15 days remaining', () => {
    let timestamp = 1000;
    const auth = createSessionAuth({ ...config, now: () => timestamp });
    const req = { headers: { 'x-forwarded-proto': 'https' }, socket: { remoteAddress: '127.0.0.1' },
        app: { locals: { sessionAuth: auth }, get: () => address => address === '127.0.0.1' } };
    const initial = response(req);
    const { sessionId, issuedAt } = auth.issue(initial, req);
    assert.equal(initial.cookies.get('rss_session').options.secure, true);
    assert.equal(initial.cookies.get('auth').options.secure, true);
    req.headers.cookie = 'rss_session=' + initial.cookies.get('rss_session').value;
    timestamp += 15 * DAY;
    const halfway = response(req);
    authMiddleware(req, halfway, () => {});
    assert.equal(halfway.cookies.size, 0);
    timestamp += 1000;
    const renewed = response(req);
    authMiddleware(req, renewed, () => {});
    req.headers.cookie = 'rss_session=' + renewed.cookies.get('rss_session').value;
    assert.deepEqual(auth.verify(req), { sessionId, issuedAt, epoch: 0, expiresAt: timestamp / 1000 + 30 * DAY / 1000 });
    req.socket.remoteAddress = '192.0.2.2';
    const untrusted = response(req);
    auth.issue(untrusted, req);
    assert.equal(untrusted.cookies.get('rss_session').options.secure, false);
});

test('legacy mode requires explicit allow, matches the exact hint, and cannot pass strict auth', t => {
    const previousMode = process.env.RSS_AUTH_LEGACY_COOKIE;
    delete process.env.RSS_AUTH_LEGACY_COOKIE;
    t.after(() => {
        if (previousMode === undefined) delete process.env.RSS_AUTH_LEGACY_COOKIE;
        else process.env.RSS_AUTH_LEGACY_COOKIE = previousMode;
    });
    const auth = createSessionAuth({ ...config, legacyMode: 'allow' });
    const req = { headers: { cookie: 'thing=1; auth=true' }, app: { locals: { sessionAuth: auth } } };
    let next = 0;
    authMiddleware(req, response(req), () => next++);
    assert.equal(req.authLegacy, true);
    assert.equal(next, 1);
    const denied = response(req);
    strictAuth(req, denied, () => assert.fail('Accepted legacy cookie'));
    assert.equal(denied.statusCode, 401);
    assert.equal(denied.body.code, 'SESSION_REQUIRED');
    for (const invalid of ['not_auth=true', 'auth=trueish', 'auth=true; rss_session=invalid']) {
        assert.equal(auth.hasLegacy({ headers: { cookie: invalid } }), false);
    }
    for (const legacyMode of [undefined, 'off', 'on', 'ALLOW', '']) {
        req.app.locals.sessionAuth = createSessionAuth({ ...config, legacyMode });
        const legacyOff = response(req);
        authMiddleware(req, legacyOff, () => assert.fail('Accepted cookie in legacy-off mode'));
        assert.equal(legacyOff.statusCode, 401);
    }
    req.app.locals.sessionAuth = createSessionAuth({ ...config, password: '', legacyMode: 'allow' });
    authMiddleware(req, response(req), () => assert.fail('Accepted legacy cookie with sign-in disabled'));
    assert.equal(req.authLegacy, false);
    delete req.app.locals.sessionAuth;
    process.env.RSS_AUTH_LEGACY_COOKIE = 'allow';
    const unauthenticated = response(req);
    authMiddleware(req, unauthenticated, () => assert.fail('Accepted legacy cookie without a session manager'));
    assert.equal(unauthenticated.statusCode, 401);
});

test('renewal preserves issue time and stops exactly 90 days after sign-in', () => {
    let timestamp = 1000;
    const auth = createSessionAuth({ ...config, now: () => timestamp });
    const req = { headers: {} };
    const initial = response(req);
    const { sessionId, issuedAt } = auth.issue(initial, req);
    req.headers.cookie = 'rss_session=' + initial.cookies.get('rss_session').value;
    for (const days of [20, 40, 65, 80]) {
        timestamp = 1000 + days * DAY;
        const current = auth.verify(req);
        assert.equal(current.sessionId, sessionId);
        assert.equal(current.issuedAt, issuedAt);
        const renewed = response(req);
        auth.renew(renewed, req, current);
        if (days === 80) assert.equal(renewed.cookies.size, 0);
        else {
            assert.equal(renewed.cookies.get('rss_session').options.maxAge, Math.min(30, 90 - days) * DAY);
            req.headers.cookie = 'rss_session=' + renewed.cookies.get('rss_session').value;
        }
    }
    timestamp = 1000 + 90 * DAY - 1;
    assert.equal(auth.verify(req).expiresAt, issuedAt + 90 * DAY / 1000);
    timestamp++;
    assert.equal(auth.verify(req), null);
});

test('revocation persists across reloads, covers renewed tokens, and prunes on write and load', async t => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'rss-revoke-'));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const filename = path.join(dataDir, '.session-revocations.json');
    let timestamp = 1000;
    const load = () => loadSessionAuth({ password: config.password, dataDir, now: () => timestamp });
    const auth = await load();
    const issue = () => {
        const req = { headers: {} };
        const res = response(req);
        const session = auth.issue(res, req);
        req.headers.cookie = 'rss_session=' + res.cookies.get('rss_session').value;
        return { req, session };
    };
    const first = issue();
    timestamp += DAY;
    const second = issue();
    timestamp += 19 * DAY;
    const renewed = response(first.req);
    auth.renew(renewed, first.req, first.session);
    const renewedReq = { headers: { cookie: 'rss_session=' + renewed.cookies.get('rss_session').value } };
    assert.ok(auth.verify(renewedReq));
    await Promise.all([auth.revoke(first.session), auth.revoke(second.session)]);
    const reloaded = await load();
    assert.equal(reloaded.verify(first.req), null);
    assert.equal(reloaded.verify(renewedReq), null);
    assert.equal(reloaded.verify(second.req), null);
    const state = () => readFile(filename, 'utf8').then(JSON.parse);
    assert.deepEqual((await state()).revoked, {
        [first.session.sessionId]: first.session.issuedAt + 90 * DAY / 1000,
        [second.session.sessionId]: second.session.issuedAt + 90 * DAY / 1000
    });
    assert.equal((await stat(filename)).mode & 0o777, 0o600);
    timestamp = 1000 + 90 * DAY;
    const third = issue();
    await auth.revoke(third.session);
    assert.deepEqual(Object.keys((await state()).revoked), [second.session.sessionId, third.session.sessionId]);
    timestamp += DAY;
    const current = await load();
    assert.deepEqual(Object.keys((await state()).revoked), [third.session.sessionId]);
    const active = issue();
    await current.revokeEverywhere(current.verify(active.req));
    assert.deepEqual(await state(), { epoch: 1, revoked: {} });
    assert.equal((await load()).verify(active.req), null);
    const fresh = response({ headers: {} });
    current.issue(fresh, fresh.req);
    assert.ok((await load()).verify({ headers: { cookie: 'rss_session=' + fresh.cookies.get('rss_session').value } }));
});

test('corrupt and unreadable revocation state is quarantined and replaced durably', async t => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'rss-revoke-corrupt-'));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const log = t.mock.method(console, 'error', () => {});
    const timestamp = 1_750_000_000_000;
    const load = () => loadSessionAuth({ ...config, dataDir, now: () => timestamp });
    const filename = path.join(dataDir, '.session-revocations.json');
    const quarantine = suffix => path.join(dataDir, `.session-revocations.corrupt-${timestamp + suffix}.json`);
    const issue = auth => {
        const res = response({ headers: {} });
        auth.issue(res, res.req);
        return { headers: { cookie: 'rss_session=' + res.cookies.get('rss_session').value } };
    };
    // Even an existing epoch equal to the recovery timestamp must be invalidated.
    await writeFile(filename, JSON.stringify({ epoch: timestamp / 1000, revoked: {} }));
    const before = issue(await load());
    await writeFile(filename, '{bad');
    const recovered = await load();
    assert.equal(await readFile(quarantine(0), 'utf8'), '{bad');
    assert.equal(recovered.verify(before), null);
    const state = JSON.parse(await readFile(filename, 'utf8'));
    assert.equal(state.epoch, timestamp / 1000);
    assert.deepEqual(state.revoked, {});
    assert.equal((await stat(filename)).mode & 0o777, 0o600);
    const fresh = issue(recovered);
    assert.ok((await load()).verify(fresh));

    await rm(filename);
    await mkdir(filename);
    const second = await load();
    assert.equal((await stat(quarantine(1))).isDirectory(), true);
    assert.equal(second.verify(fresh), null);
    const current = issue(second);
    assert.ok((await load()).verify(current));
    await second.revoke(second.verify(current));
    assert.equal((await load()).verify(current), null);

    // Simulate termination between moving the bad file and persisting the replacement.
    await rename(filename, quarantine(2));
    const restarted = await load();
    assert.equal(restarted.verify(fresh), null);
    assert.equal(restarted.verify(current), null);
    assert.ok((await load()).verify(issue(restarted)));
    assert.equal(log.mock.callCount(), 3);
    assert.match(log.mock.calls[0].arguments[0], /Cannot read session revocations.*invalidating all signed sessions/);
});

test('first startup persists a single mode-0600 secret across concurrent initializers', async t => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'rss-session-'));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const secrets = await Promise.all(Array.from({ length: 4 }, () => loadSessionSecret({ dataDir })));
    assert.equal(new Set(secrets).size, 1);
    assert.match(secrets[0], /^[A-Za-z0-9_-]{43}$/);
    assert.equal(await loadSessionSecret({ dataDir }), secrets[0]);
    assert.equal((await stat(path.join(dataDir, '.session-secret'))).mode & 0o777, 0o600);
    assert.equal(await loadSessionSecret({ secret: 'configured', dataDir }), 'configured');
});

test('the default session storage stays under the app root when launched from another directory', async t => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'rss-session-cwd-'));
    const cwd = process.cwd();
    t.after(async () => {
        process.chdir(cwd);
        await rm(directory, { recursive: true, force: true });
    });
    process.chdir(directory);
    const { DEFAULT_SESSION_DATA_DIR } = await import('../src/auth/session.js?alternate-cwd');
    assert.equal(DEFAULT_SESSION_DATA_DIR, fileURLToPath(new URL('../database_state/', import.meta.url)));
});
