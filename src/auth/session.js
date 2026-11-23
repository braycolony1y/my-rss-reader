import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { link, mkdir, readdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncDirectory } from '../database/sqlite/files.js';

const DAY = 86400;
const SESSION_AGE = 30 * DAY;
const SESSION_MAX_AGE = 90 * DAY;
const DEVICE_AGE = 365 * DAY;
const CLOCK_SKEW = 300;
const SESSION_COOKIE = 'rss_session';
const DEVICE_COOKIE = 'rss_device';
const SESSION_TOKEN = /^v2\.([A-Za-z0-9_-]{43})\.(\d{1,12})\.(\d{1,12})\.([A-Za-z0-9_-]{43})$/;
const DEVICE_TOKEN = /^v1\.([A-Za-z0-9_-]{43})\.(\d{1,12})\.([A-Za-z0-9_-]{43})$/;
const SESSION_ID = /^[A-Za-z0-9_-]{43}$/;
const CORRUPT_REVOCATIONS = /^\.session-revocations\.corrupt-\d+\.json$/;
export const DEFAULT_SESSION_DATA_DIR = fileURLToPath(new URL('../../database_state/', import.meta.url));

function cookie(req, name) {
    const prefix = name + '=';
    return req.headers.cookie?.split(';').map(part => part.trim())
        .find(part => part.startsWith(prefix))?.slice(prefix.length);
}

function hasLegacyAuthCookie(req, legacyMode) {
    return legacyMode === 'allow' && cookie(req, SESSION_COOKIE) === undefined && cookie(req, 'auth') === 'true';
}

export function requestProtocol(req, trustProxy = req.app?.get('trust proxy fn')) {
    if (req.secure || req.socket?.encrypted) return 'https';
    const forwarded = req.headers['x-forwarded-proto'];
    if (typeof forwarded === 'string' && trustProxy?.(req.socket?.remoteAddress, 0)) {
        if (forwarded.split(',')[0].trim().toLowerCase() === 'https') return 'https';
    }
    return 'http';
}

export async function loadSessionSecret({ secret, dataDir = DEFAULT_SESSION_DATA_DIR } = {}) {
    if (secret) return secret;
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const filename = path.join(dataDir, '.session-secret');
    const readSecret = async () => {
        const stored = (await readFile(filename, 'utf8')).trim();
        if (!stored) throw new Error('The RSS session secret file is empty.');
        return stored;
    };
    try {
        return await readSecret();
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }

    const generated = randomBytes(32).toString('base64url');
    const temporary = filename + '.' + randomBytes(12).toString('hex');
    await writeFile(temporary, generated + '\n', { flag: 'wx', mode: 0o600 });
    try {
        await link(temporary, filename);
        return generated;
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        return await readSecret();
    } finally {
        await unlink(temporary);
    }
}

export async function loadSessionAuth({ dataDir = DEFAULT_SESSION_DATA_DIR, secret, password, legacyMode, now = Date.now } = {}) {
    const filename = path.join(dataDir, '.session-revocations.json');
    async function persist(state) {
        await mkdir(dataDir, { recursive: true, mode: 0o700 });
        const temporary = filename + '.' + randomBytes(12).toString('hex');
        try {
            await writeFile(temporary, JSON.stringify(state) + '\n', { flag: 'wx', mode: 0o600, flush: true });
            await rename(temporary, filename);
            await syncDirectory(dataDir);
        } finally {
            await rm(temporary, { force: true });
        }
    }

    let state = { epoch: 0, revoked: {} };
    let stored;
    try {
        stored = JSON.parse(await readFile(filename, 'utf8'));
        const { epoch, generation, revoked } = stored ?? {};
        if (!Number.isSafeInteger(epoch) || epoch < 0 ||
            (generation !== undefined && (typeof generation !== 'string' || generation.length !== 43 || !SESSION_ID.test(generation))) ||
            !revoked || typeof revoked !== 'object' || Array.isArray(revoked) ||
            Object.entries(revoked).some(([id, expiry]) => id.length !== 43 || !SESSION_ID.test(id) || !Number.isSafeInteger(expiry))) {
            throw new Error('Invalid RSS session revocation state.');
        }
    } catch (error) {
        stored = undefined;
        const entries = await readdir(dataDir).catch(directoryError => {
            if (directoryError.code !== 'ENOENT') throw directoryError;
            return [];
        });
        // A quarantine without a current file can mean recovery was interrupted before persist().
        if (error.code !== 'ENOENT' || entries.some(entry => CORRUPT_REVOCATIONS.test(entry))) {
            const timestamp = now();
            if (error.code !== 'ENOENT') {
                let suffix = timestamp;
                while (entries.includes(`.session-revocations.corrupt-${suffix}.json`)) suffix++;
                const quarantine = path.join(dataDir, `.session-revocations.corrupt-${suffix}.json`);
                console.error(`[AUTH] Cannot read session revocations: ${error.message}. Moving the file to ${quarantine} and invalidating all signed sessions.`);
                await rename(filename, quarantine);
            } else {
                console.error('[AUTH] Session revocations are missing after quarantine. Invalidating all signed sessions.');
            }
            // The nonce prevents reuse of a signing generation if recovery repeats in the same second.
            state = { epoch: Math.floor(timestamp / 1000), generation: randomBytes(32).toString('base64url'), revoked: {} };
            await persist(state);
        }
    }
    if (stored) {
        state = { ...stored, revoked: pruneRevoked(stored.revoked, Math.floor(now() / 1000)) };
        if (Object.keys(state.revoked).length !== Object.keys(stored.revoked).length) await persist(state);
    }

    return createSessionAuth({ secret: await loadSessionSecret({ secret, dataDir }), password, legacyMode, now, state, persist });
}

function pruneRevoked(revoked, timestamp) {
    return Object.fromEntries(Object.entries(revoked).filter(([, expiry]) => expiry > timestamp));
}

export function createSessionAuth({ secret, password, legacyMode = process.env.RSS_AUTH_LEGACY_COOKIE, now = Date.now,
    state = { epoch: 0, revoked: {} }, persist = async () => {} }) {
    const digest = value => createHash('sha256').update(value).digest();
    const configured = typeof password === 'string' && password.length > 0;
    const passwordDigest = digest(configured ? password : '');
    const key = createHmac('sha256', secret).update(passwordDigest).digest();
    const sign = value => createHmac('sha256', key).update(value).digest('base64url');
    const signSession = payload => sign(state.generation
        ? `${state.epoch}.${state.generation}.${payload}` : `${state.epoch}.${payload}`);
    const signDevice = payload => sign('device.' + payload);
    const matchesSignature = (expected, signature) => {
        const candidate = Buffer.from(signature);
        const digest = Buffer.from(expected);
        return candidate.length === digest.length && timingSafeEqual(candidate, digest);
    };
    const nowSeconds = () => Math.floor(now() / 1000);
    const cookieOptions = req => ({ sameSite: 'lax', path: '/', secure: requestProtocol(req) === 'https' });
    const listeners = new Set();
    let writes = Promise.resolve();

    function updateRevocations(session, everywhere) {
        const write = writes.then(async () => {
            if (state.epoch !== session.epoch) return;
            const revoked = pruneRevoked(state.revoked, nowSeconds());
            if (!everywhere && revoked[session.sessionId]) return;
            // A different tab may already have renewed this ID past the expiry in this request.
            const expiry = session.issuedAt + SESSION_MAX_AGE;
            if (expiry > nowSeconds()) revoked[session.sessionId] = expiry;
            const next = everywhere ? { ...state, epoch: state.epoch + 1, revoked: {} } : { ...state, revoked };
            await persist(next);
            state = next;
            for (const listener of listeners) listener();
        });
        writes = write.catch(() => {});
        return write;
    }

    function isActive({ sessionId, expiresAt, epoch }) {
        const current = nowSeconds();
        return epoch === state.epoch && expiresAt > current && !(state.revoked[sessionId] > current);
    }

    function setCookies(res, req, sessionId, issuedAt) {
        const current = nowSeconds();
        const expiresAt = Math.min(current + SESSION_AGE, issuedAt + SESSION_MAX_AGE);
        const payload = `v2.${sessionId}.${issuedAt}.${expiresAt}`;
        const options = { ...cookieOptions(req), maxAge: (expiresAt - current) * 1000 };
        res.cookie(SESSION_COOKIE, payload + '.' + signSession(payload), { ...options, httpOnly: true });
        res.cookie('auth', 'true', options);
        return { sessionId, issuedAt, expiresAt, epoch: state.epoch };
    }

    function verify(req) {
        if (!configured) return null;
        const token = cookie(req, SESSION_COOKIE) || '';
        const match = token.length <= 116 && SESSION_TOKEN.exec(token);
        if (!match || match[0] !== token) return null;
        const [, sessionId, issue, expiration, signature] = match;
        const issuedAt = Number(issue);
        const expiresAt = Number(expiration);
        const session = { sessionId, issuedAt, expiresAt, epoch: state.epoch };
        if (issuedAt > nowSeconds() + CLOCK_SKEW || expiresAt <= issuedAt || expiresAt > issuedAt + SESSION_MAX_AGE || !isActive(session)) return null;
        if (!matchesSignature(signSession(`v2.${sessionId}.${issue}.${expiration}`), signature)) return null;
        return session;
    }

    function verifyDevice(req) {
        if (!configured) return null;
        const token = cookie(req, DEVICE_COOKIE) || '';
        const match = token.length <= 103 && DEVICE_TOKEN.exec(token);
        if (!match || match[0] !== token) return null;
        const [, deviceId, issue, signature] = match;
        const issuedAt = Number(issue);
        const current = nowSeconds();
        if (issuedAt > current + CLOCK_SKEW || issuedAt + DEVICE_AGE <= current) return null;
        return matchesSignature(signDevice(`v1.${deviceId}.${issue}`), signature) ? deviceId : null;
    }

    function issueDevice(res, req, deviceId) {
        const payload = `v1.${deviceId || randomBytes(32).toString('base64url')}.${nowSeconds()}`;
        res.cookie(DEVICE_COOKIE, payload + '.' + signDevice(payload), {
            ...cookieOptions(req), path: '/api/login', httpOnly: true, maxAge: DEVICE_AGE * 1000
        });
    }

    return {
        configured,
        verify,
        verifyDevice,
        issueDevice,
        isActive,
        onRevocation(session, close) {
            const listener = () => { if (!isActive(session)) close(); };
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        revoke: session => updateRevocations(session, false),
        revokeEverywhere: session => updateRevocations(session, true),
        hasLegacy: req => configured && hasLegacyAuthCookie(req, legacyMode),
        checkPassword(candidate) {
            const matches = timingSafeEqual(passwordDigest, digest(typeof candidate === 'string' ? candidate : ''));
            return configured && typeof candidate === 'string' && matches;
        },
        issue: (res, req) => setCookies(res, req, randomBytes(32).toString('base64url'), nowSeconds()),
        renew(res, req, session) {
            if (session.expiresAt < session.issuedAt + SESSION_MAX_AGE && session.expiresAt - nowSeconds() < 15 * DAY) {
                setCookies(res, req, session.sessionId, session.issuedAt);
            }
        },
        clear(res) {
            const options = cookieOptions(res.req);
            res.clearCookie(SESSION_COOKIE, { ...options, httpOnly: true });
            res.clearCookie('auth', options);
        }
    };
}
