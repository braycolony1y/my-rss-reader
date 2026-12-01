import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isPublisherHttpChallenge, isVerificationPage, verificationTarget } from '../articles/publisher-verification.js';
import { markerTitleScripts } from './x11-window.js';

const COMMAND_MS = 8000;
const CHALLENGE_TITLE = /just a moment|attention required|verify you are human|checking your browser/i;
const WORKSPACE_NAME = /^rss-verification-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

async function browserCall(action, run, logger, signal) {
    if (signal?.aborted) return null;
    let timer;
    let cancel;
    try {
        return await Promise.race([
            Promise.resolve().then(run),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('OpenCLI command timed out')), COMMAND_MS);
            }),
            new Promise(resolve => {
                cancel = () => resolve(null);
                signal?.addEventListener('abort', cancel, { once: true });
            })
        ]);
    } catch (error) {
        logger.warn(`[REMOTE VIEW] Could not ${action}: ${error.message}`);
        return null;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
    }
}

const NOTICE_PROBE = `(() => {
    const body = document.body;
    function sample(root, limit) {
        if (!root) return '';
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let text = '';
        for (let i = 0; i < 256 && text.length < limit; i++) {
            const node = walker.nextNode();
            if (!node) break;
            if (node.parentElement?.closest('script, style, noscript, template')) continue;
            const chunk = node.substringData(0, limit - text.length);
            if (chunk.trim()) text += chunk;
        }
        const { read } = new TextEncoder().encodeInto(text, new Uint8Array(limit));
        return text.slice(0, read);
    }
    const heading = sample(body?.querySelector('h1, h2'), 300);
    const text = sample(body, 1999);
    const frame = body?.querySelector('iframe[src*="captcha-delivery.com"], iframe[src*="challenges.cloudflare.com"]');
    return {
        url: location.href,
        // The raise-window helper briefly prefixes the title with a marker.
        title: sample(document.querySelector('title'), 220).replace(/^\\[rss-verify-[0-9a-f]{8}\\]\\s*/, ''),
        readyState: document.readyState,
        status: performance.getEntriesByType('navigation')[0]?.responseStatus || 0,
        size: text.trim().length,
        contentHtml: heading + '\\n' + text,
        challengeMarker: !!body?.querySelector('[id^="cf-chl-"], [class^="cf-chl-"], form[action*="__cf_chl"]'),
        challengeFrame: !!document.querySelector('iframe[src*="challenges.cloudflare.com"], iframe[src*="captcha-delivery.com"], .cf-turnstile, [name="cf-turnstile-response"], script[src*="challenges.cloudflare.com/turnstile"]'),
        diagnostics: { frames: frame ? [{ src: frame.src.match(/captcha-delivery\\.com|challenges\\.cloudflare\\.com/)?.[0] }] : [] }
    };
})()`;

function isChallenge(snapshot) {
    return snapshot.challengeMarker || snapshot.challengeFrame || CHALLENGE_TITLE.test(snapshot.title || '') || isPublisherHttpChallenge(snapshot.status)
        || isVerificationPage(snapshot);
}

async function sendVerificationCommand(options, action, params) {
    // Use the Page protocol against the existing daemon, with a per-command
    // deadline and no reconnect/replay for tab operations with unknown outcomes.
    const [{ requestDaemon }, { profileRouteParams, resolveProfileSelection }] = await Promise.all([
        import('../../node_modules/@jackwener/opencli/dist/src/browser/daemon-transport.js'),
        import('../../node_modules/@jackwener/opencli/dist/src/browser/profile.js')
    ]);
    const profile = options.contextId || options.preferredContextId ? {} : profileRouteParams(resolveProfileSelection());
    const response = await requestDaemon('/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        timeout: COMMAND_MS,
        body: JSON.stringify({
            ...options, ...profile, ...params, action, id: randomUUID(),
            timeout: 7, deadlineAt: Date.now() + 7000
        })
    });
    const result = await response.json();
    if (!result.ok) throw new Error(result.error || 'OpenCLI daemon command failed');
    return result;
}

export function createOpenCliVerificationPage(options, send = sendVerificationCommand) {
    const tabs = (op, params) => send(options, 'tabs', { op, ...params });
    // Always use an explicit target. Page.evaluate() can rebind a stale target
    // to a different tab, which would give a false clearance result.
    return {
        async newTab(url) { return (await tabs('new', { url })).page; },
        async listTabs() { return (await tabs('list', {})).data; },
        async resolveTarget() { return (await send(options, 'exec', { code: 'location.href' })).page; },
        async navigate(url) { return (await send(options, 'navigate', { url })).page; },
        async selectTab(page) { await tabs('select', { page }); },
        async closeWorkspace() { await send(options, 'close-window', {}); },
        async inspect(page) {
            const result = await send(options, 'exec', { page, code: NOTICE_PROBE });
            return !result.page || result.page === page ? result.data : null;
        },
        async evaluate(page, code) { return (await send(options, 'exec', { page, code })).data; }
    };
}

async function resolveVerificationContext(options) {
    const [{ fetchDaemonStatus }, { profileRouteParams, resolveProfileSelection }] = await Promise.all([
        import('../../node_modules/@jackwener/opencli/dist/src/browser/daemon-transport.js'),
        import('../../node_modules/@jackwener/opencli/dist/src/browser/profile.js')
    ]);
    const profile = options.contextId || options.preferredContextId ? options : profileRouteParams(resolveProfileSelection());
    const status = await fetchDaemonStatus({ ...profile, timeout: COMMAND_MS });
    if (!status?.extensionConnected || !status.contextId) throw new Error('OpenCLI browser profile is unavailable');
    return status.contextId;
}

export function createOpenCliVerificationWorkspaces(dataDir, {
    send = sendVerificationCommand, resolveContext = resolveVerificationContext, logger = console
} = {}) {
    const directory = path.join(dataDir, 'remote-verification-workspaces');

    async function close(session, contextId) {
        await createOpenCliVerificationPage({ session, contextId, surface: 'browser' }, send).closeWorkspace();
        await unlink(path.join(directory, session));
    }

    return {
        async createPage(options, signal) {
            const contextId = await browserCall('resolve verification browser profile', () => resolveContext(options), logger, signal);
            if (!contextId || signal?.aborted) return null;
            const session = `rss-verification-${randomUUID()}`;
            // Record the workspace before sending tabs new. The daemon's status
            // endpoint lists CLI write locks, not the extension's tab workspaces.
            await mkdir(directory, { recursive: true, mode: 0o700 });
            await writeFile(path.join(directory, session), contextId, { flag: 'wx', mode: 0o600 });
            const { preferredContextId, ...route } = options;
            const page = createOpenCliVerificationPage({ ...route, session, contextId }, send);
            return { ...page, closeWorkspace: () => close(session, contextId) };
        },
        async cleanup(origin) {
            await browserCall('clean up leftover verification workspaces', async () => {
                const sessions = await readdir(directory).catch(error => {
                    if (error.code === 'ENOENT') return [];
                    throw error;
                });
                await Promise.all(sessions.filter(session => WORKSPACE_NAME.test(session)).map(session =>
                    browserCall(`close leftover workspace ${session}`, async () => {
                        const contextId = await readFile(path.join(directory, session), 'utf8');
                        if (!contextId) throw new Error('Missing OpenCLI workspace profile');
                        if (origin) {
                            const page = createOpenCliVerificationPage({ session, contextId, surface: 'browser' }, send);
                            const tabs = await page.listTabs();
                            if (!tabs?.some(tab => verificationTarget(tab.url)?.origin === origin)) return;
                        }
                        await close(session, contextId);
                    }, logger)));
            }, logger);
        }
    };
}

export async function openVerificationTab({ origin, url }, {
    acquireExisting = [], createPage, logger = console, signal
}) {
    const closeWorkspace = page => browserCall('close verification workspace', () => page.closeWorkspace(), logger);

    function makeTab(page, target, release, owned, challengeObserved = false, confirmClearance) {
        let closed = false;
        let lastState = '';
        return {
            get challengeObserved() { return challengeObserved; },
            confirmClearance,
            // True only when this probe shows a usable, non-challenge page of
            // the target origin. Anything undetermined (error, timeout, wrong
            // origin, unknown HTTP status) is "not cleared".
            async check() {
                if (closed) return false;
                const snapshot = await browserCall('inspect verification tab', () => page.inspect(target), logger);
                let state;
                let usable = false;
                if (!snapshot || typeof snapshot !== 'object') {
                    state = 'unknown (no probe result)';
                } else if (verificationTarget(snapshot.url)?.origin !== origin) {
                    state = `other-page ${verificationTarget(snapshot.url)?.origin || 'no-origin'}`;
                } else if (isChallenge(snapshot)) {
                    challengeObserved = true;
                    state = `challenge status=${snapshot.status || 0} title=${JSON.stringify(String(snapshot.title || '').slice(0, 60))}`;
                } else if (!['interactive', 'complete'].includes(snapshot.readyState) || !(snapshot.size >= 80)) {
                    state = `loading readyState=${snapshot.readyState} size=${snapshot.size}`;
                } else if (!(snapshot.status >= 200 && snapshot.status < 400)) {
                    state = `unknown-status status=${snapshot.status || 0}`;
                } else {
                    usable = true;
                    state = `usable status=${snapshot.status}`;
                }
                if (state !== lastState) {
                    lastState = state;
                    logger.debug?.(`[REMOTE VIEW] Verification probe for ${origin}: ${state}`);
                }
                return usable;
            },
            // Puts the tab's window on top of the X desktop (see x11-window.js).
            async raise(x11) {
                if (closed || !x11 || !await select(page, target, 'show verification tab')) return false;
                const run = (action, code) => browserCall(action, async () => { await page.evaluate(target, code); return true; }, logger);
                return x11.raise({
                    setMarker: marker => run('mark verification tab', markerTitleScripts(marker).set),
                    clearMarker: marker => run('unmark verification tab', markerTitleScripts(marker).clear)
                });
            },
            async close() {
                if (closed) return;
                closed = true;
                try {
                    if (owned) await closeWorkspace(page);
                } finally {
                    release?.();
                }
            }
        };
    }

    async function select(page, target, action) {
        return browserCall(action, async () => {
            await page.selectTab(target);
            return true;
        }, logger, signal);
    }

    for (const acquire of acquireExisting) {
        if (signal?.aborted) return null;
        const existing = await acquire(signal);
        if (!existing) continue;
        const { page, target, release, navigate, onClear } = existing;
        let borrowed = false;
        try {
            const snapshot = target && await browserCall('inspect reusable tab', () => page.inspect(target), logger, signal);
            const current = verificationTarget(snapshot?.url);
            if (current?.origin === origin) {
                const challenged = isChallenge(snapshot);
                if (current.url === url || challenged) {
                    if (await select(page, target, 'show reusable verification tab')) {
                        borrowed = true;
                        return makeTab(page, target, release, false, challenged, () => onClear?.(target));
                    }
                    continue;
                }
            }
            if (navigate && !signal?.aborted) {
                const pageId = await browserCall('navigate shared verification tab', () => navigate(url), logger);
                if (pageId && await select(page, pageId, 'show shared verification tab')) {
                    borrowed = true;
                    return makeTab(page, pageId, release, false, false, () => onClear?.(pageId));
                }
            }
        } finally {
            if (!borrowed) release();
        }
    }

    if (signal?.aborted || !createPage) return null;
    const page = await createPage(signal);
    if (!page) return null;
    // A new-tab command can succeed after the request expires. Give it its
    // command budget before cleaning up the named workspace.
    const target = signal?.aborted ? null : await browserCall('open publisher verification tab', () => page.newTab(url), logger);
    if (typeof target === 'string' && target && await select(page, target, 'show publisher verification tab')) {
        return makeTab(page, target, null, true);
    }
    await closeWorkspace(page);
    return null;
}
