import { execFile as nodeExecFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { x11Env } from './x11-env.js';

const COMMAND_MS = 3000;
const SEARCH_MS = 3000;
const SEARCH_POLL_MS = 250;
const MARKER = /^rss-verify-[0-9a-f]{8}$/;

// Raises the Chromium window that hosts a given tab, so the remote view shows
// it. Only xdotool is used, with argument arrays (no shell). Every failure is
// logged and swallowed: without xdotool the feature simply does nothing.
export function createX11Window({
    execFile = nodeExecFile,
    env = process.env,
    command = 'xdotool',
    logger = console,
    commandMs = COMMAND_MS,
    searchMs = SEARCH_MS,
    pollMs = SEARCH_POLL_MS,
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
    now = Date.now,
    newMarker = () => `rss-verify-${randomBytes(4).toString('hex')}`
} = {}) {
    let missing = false;

    function run(args) {
        const launchEnv = x11Env({ DISPLAY: env.DISPLAY, XAUTHORITY: env.XAUTHORITY, PATH: env.PATH, HOME: env.HOME, LANG: env.LANG });
        return new Promise((resolve, reject) => {
            try {
                execFile(command, args, { env: launchEnv, timeout: commandMs, windowsHide: true }, (error, stdout) => {
                    if (error) reject(error);
                    else resolve(String(stdout ?? ''));
                });
            } catch (error) {
                reject(error);
            }
        });
    }

    async function attempt(args) {
        if (missing) return null;
        try {
            return await run(args);
        } catch (error) {
            if (error?.code === 'ENOENT') {
                missing = true;
                logger.warn(`[REMOTE VIEW] ${command} is not installed; cannot raise the verification window`);
            } else if (!(args[0] === 'search' && error?.code === 1)) {
                // xdotool search exits 1 when nothing matches; that is not an error.
                logger.warn(`[REMOTE VIEW] ${command} ${args[0]} failed: ${error?.message || error}`);
            }
            return null;
        }
    }

    async function findWindows(marker) {
        const deadline = now() + searchMs;
        for (;;) {
            const out = await attempt(['search', '--name', marker]);
            const ids = String(out ?? '').split('\n').map(line => line.trim()).filter(line => /^\d+$/.test(line));
            if (ids.length) return ids;
            if (missing || now() >= deadline) return [];
            await sleep(pollMs);
        }
    }

    async function activate(windowId) {
        if (await attempt(['windowactivate', '--sync', windowId]) === null) {
            // The window manager may refuse activation; still try to stack it.
            if (missing) return false;
            await attempt(['windowraise', windowId]);
        }
        await attempt(['windowsize', windowId, '100%', '100%']);
        await attempt(['windowmove', windowId, '0', '0']);
        return !missing;
    }

    return {
        get missing() { return missing; },
        findWindows,
        activate,
        // setMarker(marker) must put the marker in the tab's title and
        // clearMarker(marker) must remove it again; both may fail harmlessly.
        async raise({ setMarker, clearMarker, beforeActivate }) {
            if (missing) return false;
            const marker = newMarker();
            if (!MARKER.test(marker)) return false;
            try {
                if (await setMarker(marker) === false) return false;
                const ids = await findWindows(marker);
                if (!ids.length) {
                    if (!missing) logger.warn('[REMOTE VIEW] Could not find the verification browser window to raise');
                    return false;
                }
                await beforeActivate?.();
                return await activate(ids[0]);
            } catch (error) {
                logger.warn(`[REMOTE VIEW] Could not raise the verification window: ${error.message}`);
                return false;
            } finally {
                try { await clearMarker(marker); } catch (error) {
                    logger.warn(`[REMOTE VIEW] Could not restore the tab title: ${error.message}`);
                }
            }
        }
    };
}

// The tab-title strings used with createX11Window().raise().
export function markerTitleScripts(marker) {
    const prefix = `[${marker}] `;
    return {
        set: `(() => { const p = ${JSON.stringify(prefix)}; if (!document.title.startsWith(p)) document.title = p + document.title; return true; })()`,
        clear: `(() => { const p = ${JSON.stringify(prefix)}; if (document.title.startsWith(p)) document.title = document.title.slice(p.length); return true; })()`
    };
}
