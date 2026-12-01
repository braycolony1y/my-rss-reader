import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { cooldownIncident } from '../articles/cooldown-recovery.js';
import { publisherVerificationRecords, verificationTarget } from '../articles/publisher-verification.js';
import { remoteViewDuration } from './tickets.js';

const MULTIPART_SUFFIXES = new Set([
    'ac.uk', 'co.uk', 'gov.uk', 'ltd.uk', 'me.uk', 'net.uk', 'org.uk', 'plc.uk', 'sch.uk',
    'ac.vn', 'biz.vn', 'com.vn', 'edu.vn', 'gov.vn', 'health.vn', 'info.vn', 'int.vn', 'name.vn', 'net.vn', 'org.vn', 'pro.vn',
    'com.au', 'edu.au', 'gov.au', 'net.au', 'org.au', 'co.jp', 'ne.jp', 'or.jp', 'com.sg', 'com.hk',
    'blogspot.com', 'github.io', 'pages.dev', 'substack.com', 'wordpress.com'
]);

function registrableDomain(host) {
    if (isIP(host) || host.startsWith('[')) return null;
    const labels = host.split('.');
    const suffixLength = MULTIPART_SUFFIXES.has(labels.slice(-2).join('.')) ? 2 : 1;
    return labels.length > suffixLength ? labels.slice(-suffixLength - 1).join('.') : null;
}

export function createRemoteVerificationSessions({
    openTab, progress, cooldown, records = publisherVerificationRecords,
    pollMs = 3000, graceMs = 2000, connectMs = 30_000, prepareMs = 20_000, logger = console,
    maxMs = remoteViewDuration(process.env.RSS_REMOTE_VIEW_VERIFICATION_MAX_MS, 600_000),
    // Clearance needs this many consecutive good probes, and evidence that the
    // tab really was challenged (or that the session stayed open this long).
    clearProbes = 2, minOpenMs = 20_000, now = Date.now,
    // Optional host integrations (null in tests that do not inject fakes).
    x11 = null, screensaver = null
}) {
    let current;
    const cleared = new Map();

    function later(run, delay) {
        const timer = setTimeout(run, delay);
        timer.unref();
        return timer;
    }

    function check(session, { confirm = false } = {}) {
        if (session.verificationCleared || !session.tab) return Promise.resolve();
        if (session.checking) return session.checking;
        session.checking = (async () => {
            const record = records.get(session.origin);
            // A closing session confirms with back-to-back probes; polling
            // gets its second probe from the next poll.
            for (;;) {
                if (!await session.tab.check()) {
                    session.goodProbes = 0;
                    return;
                }
                session.goodProbes = (session.goodProbes || 0) + 1;
                if (session.goodProbes >= clearProbes || !confirm) break;
            }
            if (records.get(session.origin) !== record) return;
            if (session.goodProbes < clearProbes) return;
            const sawChallenge = Boolean(session.tab.challengeObserved);
            if (!sawChallenge && now() - (session.openedAt ?? now()) < minOpenMs) return;
            const state = await cooldown.inspect(session.url);
            if (records.get(session.origin) !== record) return;
            const incident = cooldownIncident(state);
            if (incident) {
                const reset = await cooldown.reset(session.url, incident);
                if (!reset && (await cooldown.inspect(session.url)).remainingMs > 0) return;
            } else if (state.remainingMs > 0) return;
            if (records.get(session.origin) !== record) return;
            session.tab.confirmClearance?.();
            records.clear(session.origin, record);
            session.verificationCleared = true;
            progress.clearArticleVerification(session.requestId);
        })().catch(error => logger.warn('[REMOTE VIEW] Could not confirm publisher verification:', error.message))
            .finally(() => { session.checking = null; });
        return session.checking;
    }

    function end(session, { finalCheck = true, reason = 'Remote verification closed' } = {}) {
        if (session.ending) return session.ending;
        clearTimeout(session.timer);
        clearTimeout(session.lifetimeTimer);
        screensaver?.stop();
        session.ending = Promise.resolve().then(async () => {
            session.closeConnection?.(reason);
            await session.prepared;
            await session.checking;
            if (finalCheck) await check(session, { confirm: true });
            await session.tab?.close();
            if (session.verificationCleared) {
                cleared.set(session.id, session.sessionId);
                if (cleared.size > 128) cleared.delete(cleared.keys().next().value);
                later(() => cleared.delete(session.id), 120_000);
            }
            return { verificationCleared: Boolean(session.verificationCleared) };
        }).catch(error => {
            logger.warn('[REMOTE VIEW] Could not release verification tab:', error.message);
            return { verificationCleared: Boolean(session.verificationCleared) };
        }).finally(() => {
            if (session.tab) logger.info(`[REMOTE VIEW] Publisher verification ended for ${session.origin} (challengeObserved=${Boolean(session.tab.challengeObserved)}, cleared=${Boolean(session.verificationCleared)})`);
            if (current === session) current = null;
        });
        return session.ending;
    }

    // Re-run on every (re)connect: another window may have been raised since.
    async function raise(session) {
        try {
            if (!x11 || !session.tab?.raise || session.ending) return;
            await screensaver?.poke();
            await session.tab.raise(x11);
        } catch (error) {
            logger.warn('[REMOTE VIEW] Could not raise the verification window:', error.message);
        }
    }

    async function poll(session) {
        await check(session);
        if (session.ending) return;
        session.timer = session.verificationCleared
            ? later(() => end(session, { reason: 'Publisher verification cleared' }), graceMs)
            : later(() => poll(session), pollMs);
    }

    const owns = (session, id, sessionId) => session?.id === id && session.sessionId === sessionId;
    return {
        target: (state, url) => getRemoteVerificationTarget(state, url, { records, cooldown }),
        async prepare({ sessionId, requestId, origin, url }) {
            const preparation = new AbortController();
            let timer;
            const deadline = new Promise((_, reject) => {
                timer = setTimeout(() => {
                    const error = Object.assign(new Error('Timed out preparing the reader’s browser for remote verification. Please retry.'), { status: 503 });
                    reject(error);
                    preparation.abort(error);
                }, prepareMs);
            });
            try {
                while (current?.ending) await Promise.race([current.ending, deadline]);
                if (current) {
                    if (current.sessionId === sessionId && current.requestId === requestId
                        && current.url === url && !current.verificationCleared) {
                        const session = current;
                        const tab = await Promise.race([session.prepared, deadline]);
                        return tab && !session.ending ? session.id : null;
                    }
                    throw Object.assign(new Error('Another remote verification is already open.'), { status: 409 });
                }
                const session = { id: randomUUID(), sessionId, requestId, origin, url };
                current = session;
                const opening = Promise.resolve().then(() => openTab({ origin, url }, requestId, preparation.signal))
                    .then(async tab => {
                        if (preparation.signal.aborted) {
                            await tab?.close();
                            return null;
                        }
                        session.tab = tab;
                        return tab;
                    }).catch(error => {
                        logger.warn('[REMOTE VIEW] Could not prepare publisher tab:', error.message);
                        return null;
                    });
                session.prepared = Promise.race([opening, deadline]);
                try {
                    if (!await session.prepared || session.ending) return null;
                    session.timer = later(() => end(session, { finalCheck: false }), connectMs);
                    // Reconnecting resets the viewer connection but keeps the same tab reservation.
                    session.lifetimeTimer = later(() => end(session, { reason: 'Remote verification time limit' }), maxMs);
                    return session.id;
                } finally {
                    if (!session.tab && current === session && !session.ending) current = null;
                }
            } finally {
                clearTimeout(timer);
            }
        },
        canAttach(ticket) {
            const session = current;
            const state = progress.articleFetchProgress.get(ticket.requestId);
            if (owns(session, ticket.verificationId, ticket.sessionId) && session.tab
                && session.requestId === ticket.requestId && session.origin === ticket.origin && session.url === ticket.url
                && !session.ending && !session.verificationCleared && !state?.verificationCleared
                && (state?.publisherVerification || (state?.requiresHumanVerification && !state.done))) return session;
            return null;
        },
        attach(ws, ticket, bridge, session) {
            if (session.ending || session.verificationCleared) return ws.close(1008, 'Remote verification ended');
            const connection = Symbol();
            session.connection = connection;
            clearTimeout(session.timer);
            session.closeConnection = bridge.attach(ws, ticket, () => {
                if (session.connection === connection) void end(session);
            });
            session.openedAt ??= now();
            screensaver?.start();
            void raise(session);
            if (!session.checking) session.timer = later(() => poll(session), pollMs);
        },
        status(id, sessionId) {
            if (owns(current, id, sessionId)) return { active: true, verificationCleared: Boolean(current.verificationCleared) };
            return { active: false, verificationCleared: cleared.get(id) === sessionId };
        },
        close(id, sessionId) {
            if (owns(current, id, sessionId)) return end(current);
            return { verificationCleared: cleared.get(id) === sessionId };
        },
        closeAll(reason) {
            if (current) return end(current, { finalCheck: false, reason });
        }
    };
}

export async function getRemoteVerificationTarget(state, url, { records = publisherVerificationRecords, cooldown }) {
    const pending = state?.requiresHumanVerification === true && !state.done;
    if (state?.verificationCleared) return null;
    const target = verificationTarget((pending && state.verificationUrl) || state?.publisherVerification?.url);
    const article = verificationTarget(state?.articleUrl);
    if (!article || !target || (url !== undefined && verificationTarget(url)?.url !== target.url)) return null;
    const articleHost = new URL(article.url).hostname.replace(/\.$/, '');
    const targetHost = new URL(target.url).hostname.replace(/\.$/, '');
    const domain = registrableDomain(articleHost);
    if (articleHost !== targetHost && (!domain || domain !== registrableDomain(targetHost))) return null;
    if (pending || records.recent(target.origin)) return target;
    if (state.publisherVerification?.remoteEligible && (await cooldown.inspect(target.url)).remainingMs > 0) return target;
    return null;
}
