import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { createArticleProgress } from '../src/articles/progress.js';
import { createX11VncBridge } from '../src/remote-view/bridge.js';
import { openInetdSocket } from '../src/remote-view/inetd.js';
import { createRfbActivityTracker } from '../src/remote-view/rfb-activity.js';

const command = fileURLToPath(new URL('./helpers/fake-x11vnc.js', import.meta.url));

async function fixture(t, limits = {}, ignoreTerm = false) {
    const directory = await mkdtemp(path.join(tmpdir(), 'rss-bridge-'));
    const log = path.join(directory, 'argv.jsonl');
    const progress = createArticleProgress();
    const exits = [];
    const bridge = createX11VncBridge({
        command, limits,
        env: { ...process.env, DISPLAY: ':0', XAUTHORITY: '/test/.Xauthority', ADMIN_PASSWORD: 'test secret' },
        onArticleProgress: progress.onArticleProgress,
        spawnImpl: (file, args, options) => {
            assert.deepEqual(Object.keys(options.env).sort(), ['DISPLAY', 'HOME', 'LANG', 'PATH', 'XAUTHORITY']);
            const child = spawn(file, args, { ...options, env: {
                ...options.env, FAKE_X11VNC_LOG: log, FAKE_X11VNC_IGNORE_TERM: ignoreTerm ? '1' : '0'
            } });
            exits.push(once(child, 'close'));
            return child;
        }
    });
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    server.on('connection', (ws, req) => bridge.attach(ws, {
        requestId: 'request', viewOnly: req.url === '/view-only'
    }));
    t.after(async () => {
        bridge.closeAll('Test complete', { force: true });
        for (const ws of server.clients) ws.terminate();
        await new Promise(resolve => server.close(resolve));
        await Promise.all(exits);
        await rm(directory, { recursive: true, force: true });
    });
    await once(server, 'listening');

    async function open(viewOnly = false) {
        const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/${viewOnly ? 'view-only' : ''}`);
        const [banner, binary] = await Promise.race([
            once(ws, 'message'),
            once(ws, 'close').then(([code, reason]) => { throw new Error(`Socket closed before the RFB banner (${code} ${reason})`); })
        ]);
        assert.equal(binary, true);
        assert.equal(banner.toString(), 'RFB 003.008\n');
        return ws;
    }

    return { open, progress, bridge, exits, async readLog() {
        return (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    } };
}

test('bridge passes safe argv and view-only, transports binary data, and stops the child on close', { timeout: 6000 }, async t => {
    const { open, exits, readLog, bridge } = await fixture(t, {}, true);
    assert.equal(bridge.available(), true);
    const ws = await open(true);
    const [{ args }] = await readLog();
    assert.deepEqual(args, ['-inetd', '-display', ':0', '-auth', '/test/.Xauthority', '-norc', '-noremote',
        '-nosel', '-noclipboard', '-noprimary', '-nosetclipboard', '-nobell', '-nevershared', '-ncache', '0',
        '-wait', '30', '-defer', '30', '-q', '-viewonly']);
    const echo = once(ws, 'message');
    ws.send(Buffer.from([0, 255, 0]));
    assert.deepEqual((await echo)[0], Buffer.from([0, 255, 0]));
    ws.close();
    await once(ws, 'close');
    assert.deepEqual(await exits[0], [null, 'SIGKILL']);
    assert.deepEqual(bridge.status(), { active: false });
});

test('new connections replace the old child, and progress end closes the active connection', { timeout: 6000 }, async t => {
    const { open, readLog, exits, progress } = await fixture(t);
    const original = await open();
    const replaced = once(original, 'close');
    const replacement = await open(true);
    assert.match((await replaced)[1].toString(), /replaced/);
    await exits[0];
    const log = await readLog();
    assert.notEqual(log[0].pid, log[1].pid);
    assert.equal(log[0].args.includes('-viewonly'), false);
    progress.updateArticleFetchProgress('another', 'complete', 'Finished');
    const closed = once(replacement, 'close');
    progress.finishArticleFetchProgress('request', 'Finished');
    assert.match((await closed)[1].toString(), /verification ended/);
    await exits[1];
});

test('shutdown force-kills a child that ignores termination while closing the remote view', { timeout: 6000 }, async t => {
    const { open, exits, bridge } = await fixture(t, {}, true);
    const ws = await open();
    const closed = once(ws, 'close');
    const graceful = bridge.closeAll('Server shutting down');
    await bridge.closeAll('Server exited', { force: true });
    await graceful;
    assert.deepEqual(await exits[0], [null, 'SIGKILL']);
    assert.match((await closed)[1].toString(), /Server shutting down/);
    assert.deepEqual(bridge.status(), { active: false });
});

test('a nonterminal progress update closes the connection when verification clears', { timeout: 6000 }, async t => {
    const { open, progress } = await fixture(t);
    const ws = await open();
    const closed = once(ws, 'close');
    progress.updateArticleFetchProgress('request', 'extracting', 'Reading the article');
    assert.match((await closed)[1].toString(), /verification ended/);
});

test('idle timeout applies when the client sends no bytes', { timeout: 10000 }, async t => {
    const { open, exits } = await fixture(t, { idleMs: 1500 });
    const ws = await open();
    assert.match((await once(ws, 'close'))[1].toString(), /idle timeout/);
    await exits[0];
});

const version = Buffer.from('RFB 003.008\n');
const handshake = Buffer.concat([version, Buffer.from([1, 1])]);
const framebufferUpdate = Buffer.from([3, 1, 0, 0, 0, 0, 2, 0, 2, 0]);
const key = Buffer.from([4, 1, 0, 0, 0, 0, 0, 65]);

test('idle timeout applies during continuous framebuffer polling after the RFB handshake', { timeout: 10000 }, async t => {
    const { open, exits } = await fixture(t, { idleMs: 1500, maxMs: 4000 });
    const ws = await open();
    const closed = once(ws, 'close');
    ws.send(handshake.subarray(0, 7));
    ws.send(Buffer.concat([handshake.subarray(7), framebufferUpdate]));
    const timer = setInterval(() => ws.send(framebufferUpdate), 40);
    try {
        assert.match((await closed)[1].toString(), /idle timeout/);
        await exits[0];
    } finally {
        clearInterval(timer);
    }
});

test('hard time limit applies while the client is sending bytes', { timeout: 10000 }, async t => {
    const { open, exits } = await fixture(t, { idleMs: 1500, maxMs: 2200 });
    const ws = await open();
    ws.send(handshake);
    const timer = setInterval(() => ws.send(key), 40);
    try {
        assert.match((await once(ws, 'close'))[1].toString(), /time limit/);
        await exits[0];
    } finally {
        clearInterval(timer);
    }
});

test('RFB activity handles split and coalesced handshake, framebuffer, encoding and input messages', () => {
    const activity = createRfbActivityTracker();
    const pixelFormat = Buffer.alloc(20);
    const encodings = Buffer.from([2, 0, 0, 2, 4, 5, 6, 0, 255, 248, 3, 5]);
    for (const byte of handshake.subarray(0, -1)) assert.equal(activity(Buffer.from([byte])), false);
    assert.equal(activity(Buffer.concat([handshake.subarray(-1), pixelFormat, encodings.subarray(0, 5)])), false);
    assert.equal(activity(Buffer.concat([encodings.subarray(5), framebufferUpdate, key.subarray(0, 4)])), false);
    assert.equal(activity(Buffer.concat([key.subarray(4), framebufferUpdate])), true);
    assert.equal(activity(framebufferUpdate), false);

    const pointer = Buffer.from([5, 0, 0, 10, 0, 20]);
    assert.equal(activity(pointer.subarray(0, 4)), false);
    assert.equal(activity(pointer.subarray(4)), true);
    assert.equal(activity(Buffer.concat([pointer, pointer])), false);
    pointer[5]++;
    assert.equal(activity(pointer), true);
    pointer[1] = 1;
    assert.equal(activity(pointer), true);
    assert.equal(activity(pointer), false);

    const clipboard = Buffer.from([6, 0, 0, 0, 0, 0, 0, 3, 4, 5, 6]);
    assert.equal(activity(clipboard.subarray(0, 9)), false);
    assert.equal(activity(Buffer.concat([clipboard.subarray(9), framebufferUpdate])), true);
    assert.equal(activity(framebufferUpdate), false);
});

test('RFB parser recognizes 3.3, VNC authentication and known extensions, and falls back on an unknown stream', () => {
    const rfb33 = createRfbActivityTracker();
    assert.equal(rfb33(Buffer.concat([Buffer.from('RFB 003.003\n\x01'), framebufferUpdate])), false);
    assert.equal(rfb33(key), true);

    const activity = createRfbActivityTracker();
    assert.equal(activity(Buffer.concat([version, Buffer.from([2]), Buffer.alloc(16, 4), Buffer.from([1])])), false);
    const fence = Buffer.from([248, 0, 0, 0, 0, 0, 0, 0, 2, 4, 5]);
    const extendedKey = Buffer.from([255, 0, 0, 1, 0, 0, 0, 65, 0, 0, 0, 30]);
    const xvp = Buffer.from([250, 0, 1, 2]);
    assert.equal(activity(Buffer.concat([fence, Buffer.alloc(10, 150), xvp.subarray(0, 2)])), false);
    assert.equal(activity(Buffer.concat([xvp.subarray(2), framebufferUpdate, extendedKey.subarray(0, 8)])), false);
    assert.equal(activity(Buffer.concat([extendedKey.subarray(8), framebufferUpdate])), true);
    assert.equal(activity(framebufferUpdate), false);
    assert.equal(activity(Buffer.from([5, 0x80, 0, 10, 0, 20])), false);
    assert.equal(activity(Buffer.from([1])), true);
    assert.equal(activity(Buffer.from([5, 0x80, 0, 10, 0, 20, 1])), false);
    assert.equal(activity(Buffer.from([99])), true);
    assert.equal(activity(framebufferUpdate), true);
    const unsupported = createRfbActivityTracker();
    assert.equal(unsupported(Buffer.concat([version, Buffer.from([16])])), true);
    assert.equal(unsupported(framebufferUpdate), true);
    assert.equal(unsupported(Buffer.alloc(0)), false);
});

test('inetd rejects the right port on the wrong loopback address and closes its listener on timeout', async () => {
    let openedPort;
    await assert.rejects(openInetdSocket(new AbortController().signal, {
        timeoutMs: 100,
        connect(port, host) {
            openedPort = port;
            return createConnection({ port, host, localAddress: '127.0.0.2' });
        }
    }), /Timed out opening/);
    assert.ok(openedPort);
    const reconnect = createConnection(openedPort, '127.0.0.1');
    const [error] = await once(reconnect, 'error');
    assert.equal(error.code, 'ECONNREFUSED');
});
