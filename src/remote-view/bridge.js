import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { setPriority } from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { x11Env } from '../browser/x11-env.js';
import { openInetdSocket } from './inetd.js';
import { createRfbActivityTracker } from './rfb-activity.js';
import { remoteViewDuration } from './tickets.js';

const OUTPUT_HIGH_WATER_MARK = 4 * 1024 * 1024;
const LOG_BYTES = 8192;

export function createX11VncBridge({
    env = process.env,
    command = env.RSS_REMOTE_VIEW_X11VNC || 'x11vnc',
    spawnImpl = spawn,
    limits = {},
    now = Date.now,
    onArticleProgress
} = {}) {
    const idleMs = limits.idleMs ?? remoteViewDuration(env.RSS_REMOTE_VIEW_IDLE_MS, 180000);
    const maxMs = limits.maxMs ?? remoteViewDuration(env.RSS_REMOTE_VIEW_MAX_MS, 600000);
    const children = new Set();
    let current;
    let stderrTail = Buffer.alloc(0);

    function available() {
        const candidates = command.includes('/') ? [command]
            : (env.PATH ?? '/usr/bin:/bin').split(path.delimiter).map(dir => path.join(dir, command));
        return candidates.some(filename => {
            try {
                if (!statSync(filename).isFile()) return false;
                accessSync(filename, constants.X_OK);
                return true;
            } catch {
                return false;
            }
        });
    }

    function logStderr(chunk) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        stderrTail = Buffer.concat([stderrTail, bytes.subarray(-LOG_BYTES)]).subarray(-LOG_BYTES);
    }

    function close(session, reason, code = 1000) {
        if (session.closed) return;
        session.closed = true;
        if (current === session) current = undefined;
        clearTimeout(session.idleTimer);
        clearTimeout(session.maxTimer);
        session.unsubscribe?.();
        session.abort.abort();
        if (session.child && children.has(session)) {
            session.child.kill('SIGTERM');
            session.killTimer = setTimeout(() => session.child.kill('SIGKILL'), 2000);
            session.killTimer.unref();
        }
        session.stream?.destroy();
        if (session.ws.readyState === WebSocket.OPEN) {
            session.ws.resume();
            session.ws.close(code, reason);
            const forceClose = setTimeout(() => session.ws.terminate(), 1000);
            forceClose.unref();
            session.ws.once('close', () => clearTimeout(forceClose));
        }
    }

    async function start(session) {
        await Promise.all([...children].map(previous => previous.exited));
        if (session.closed) return;
        const { stream, peer } = await openInetdSocket(session.abort.signal);
        if (session.closed) {
            peer.destroy();
            stream.destroy();
            return;
        }
        session.stream = stream;
        const launchEnv = x11Env({ DISPLAY: env.DISPLAY, XAUTHORITY: env.XAUTHORITY, PATH: env.PATH, HOME: env.HOME, LANG: env.LANG });
        const args = [
            '-inetd', '-display', launchEnv.DISPLAY,
            ...(launchEnv.XAUTHORITY ? ['-auth', launchEnv.XAUTHORITY] : []),
            '-norc', '-noremote', '-nosel', '-noclipboard', '-noprimary',
            '-nosetclipboard', '-nobell', '-nevershared', '-ncache', '0',
            '-wait', '30', '-defer', '30', '-q',
            ...(session.viewOnly ? ['-viewonly'] : [])
        ];
        let child;
        try {
            child = spawnImpl(command, args, { stdio: [peer, peer, 'pipe'], env: launchEnv });
        } finally {
            peer.destroy();
        }
        session.child = child;
        children.add(session);
        session.exited = new Promise(resolve => child.once('close', (code, signal) => {
            clearTimeout(session.killTimer);
            children.delete(session);
            close(session, 'Remote display disconnected', code === 0 && !signal ? 1000 : 1011);
            resolve();
        }));
        if (child.pid) {
            try { setPriority(child.pid, 10); } catch { /* Best effort. */ }
        }
        child.stderr.on('data', logStderr);
        child.on('error', error => {
            logStderr(String(error));
            close(session, 'Remote display unavailable', 1011);
        });

        const { ws } = session;
        stream.on('error', () => close(session, 'Remote display disconnected', 1011));
        stream.on('close', () => close(session, 'Remote display disconnected'));
        stream.on('drain', () => {
            if (!session.closed) ws.resume();
        });
        stream.on('data', chunk => {
            if (session.closed || ws.readyState !== WebSocket.OPEN) return;
            ws.send(chunk, { binary: true }, error => {
                if (error) close(session, 'Remote connection interrupted', 1011);
                else if (!session.closed && ws.bufferedAmount <= OUTPUT_HIGH_WATER_MARK) stream.resume();
            });
            if (ws.bufferedAmount > OUTPUT_HIGH_WATER_MARK) stream.pause();
        });
        const hasActivity = createRfbActivityTracker();
        ws.on('message', (bytes, isBinary) => {
            if (session.closed) return;
            if (!isBinary) return close(session, 'Binary messages required', 1003);
            if (bytes.length === 0) return;
            if (hasActivity(bytes)) session.resetIdle();
            if (!stream.write(bytes)) ws.pause();
        });
        ws.resume();
    }

    function attach(ws, { requestId, viewOnly }) {
        if (current) close(current, 'Remote view replaced by a new connection');
        const session = { ws, requestId, viewOnly, startedAt: now(), abort: new AbortController() };
        current = session;
        ws.pause();
        ws.on('error', () => close(session, 'Remote connection interrupted', 1011));
        ws.once('close', () => close(session, 'Remote view closed'));
        session.resetIdle = () => {
            clearTimeout(session.idleTimer);
            session.idleTimer = setTimeout(() => close(session, 'Remote view idle timeout'), idleMs);
            session.idleTimer.unref();
        };
        session.resetIdle();
        session.maxTimer = setTimeout(() => close(session, 'Remote view time limit'), maxMs);
        session.maxTimer.unref();
        session.unsubscribe = onArticleProgress?.((id, progress) => {
            if (id === requestId && (progress.done || !progress.requiresHumanVerification)) {
                close(session, 'Article verification ended');
            }
        });
        void start(session).catch(error => {
            if (session.closed) return;
            logStderr(String(error));
            close(session, 'Remote display unavailable', 1011);
        });
    }

    return {
        attach,
        available,
        status: () => current ? { active: true, viewOnly: current.viewOnly, startedAt: current.startedAt } : { active: false },
        get stderrTail() { return stderrTail.toString('utf8'); },
        closeAll(reason, { force = false } = {}) {
            if (current) close(current, reason);
            if (force) {
                for (const session of children) session.child.kill('SIGKILL');
            }
            return Promise.all([...children].map(session => session.exited));
        }
    };
}
