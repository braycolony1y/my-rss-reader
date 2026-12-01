import assert from 'node:assert/strict';
import test from 'node:test';
import { createPublisherVerificationRecords } from '../src/articles/publisher-verification.js';
import { createRemoteVerificationSessions } from '../src/remote-view/verification-sessions.js';

const url = 'https://voz.vn/t/fixture.1';
const origin = 'https://voz.vn';
const ticket = { requestId: 'req', sessionId: 'sess', origin, url };

async function until(condition, label) {
    for (let i = 0; i < 300; i++) {
        if (condition()) return;
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail(`timed out waiting for ${label}`);
}

function setup(options = {}) {
    let clock = 1_000_000;
    const records = createPublisherVerificationRecords({ now: () => clock });
    records.record(url, 'test');
    const probes = [];
    const events = [];
    const tab = {
        challengeObserved: options.challengeObserved ?? false,
        check: async () => { const next = probes.length ? probes.shift() : options.fallback ?? false; if (next instanceof Error) throw next; return next; },
        raise: async x11 => { events.push('raise'); return x11 ? true : false; },
        close: async () => { events.push('close'); }
    };
    const progress = {
        articleFetchProgress: new Map([['req', { publisherVerification: { url }, requiresHumanVerification: true }]]),
        clearArticleVerification: id => events.push(`clear:${id}`)
    };
    const screensaver = { start: () => events.push('ss:start'), stop: () => events.push('ss:stop'), poke: async () => { events.push('ss:poke'); } };
    const sessions = createRemoteVerificationSessions({
        openTab: async () => tab, progress, records, pollMs: 5, graceMs: 5, now: () => clock,
        cooldown: { inspect: async () => ({ remainingMs: 0 }), reset: async () => true },
        logger: { info() {}, warn() {}, debug() {} },
        x11: {}, screensaver
    });
    const bridge = { attach: (_ws, _ticket, onClose) => { bridge.onClose = onClose; return reason => events.push(`closed:${reason}`); } };
    return {
        sessions, tab, probes, events, records, bridge,
        advance: ms => { clock += ms; },
        async open() {
            const id = await sessions.prepare({ ...ticket });
            const session = sessions.canAttach({ ...ticket, verificationId: id });
            assert.ok(session);
            sessions.attach({ close() {} }, ticket, bridge, session);
            return { id, session };
        },
        cleared: () => events.some(event => event.startsWith('clear:'))
    };
}

test('probe errors and stale tabs never clear', async () => {
    const f = setup({ challengeObserved: true });
    f.probes.push(new Error('boom'), false, false);
    const { session } = await f.open();
    await until(() => f.probes.length === 0, 'probes consumed');
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(f.cleared(), false);
    assert.equal(session.verificationCleared, undefined);
    await f.sessions.closeAll('test');
});

test('one good probe followed by a bad one resets the streak', async () => {
    const f = setup({ challengeObserved: true });
    f.probes.push(true, false, true, false);
    await f.open();
    await until(() => f.probes.length === 0, 'probes consumed');
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(f.cleared(), false);
    await f.sessions.closeAll('test');
});

test('two consecutive good probes clear when a challenge was observed', async () => {
    const f = setup({ challengeObserved: true, fallback: true });
    const { session } = await f.open();
    await until(() => f.cleared(), 'clearance');
    assert.equal(session.goodProbes >= 2, true);
    assert.equal(f.records.get(origin), undefined);
    await until(() => f.events.includes('close'), 'session end');
});

test('without an observed challenge, clearance waits for the session to be open 20s', async () => {
    const f = setup({ challengeObserved: false, fallback: true });
    await f.open();
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(f.cleared(), false);
    f.advance(19_000);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(f.cleared(), false);
    f.advance(1_000);
    await until(() => f.cleared(), 'clearance after 20s');
});

test('closing confirms with back-to-back probes but still honors the challenge-or-20s rule', async () => {
    const quick = setup({ challengeObserved: false, fallback: true });
    const { id } = await quick.open();
    assert.deepEqual(await quick.sessions.close(id, 'sess'), { verificationCleared: false });

    const challenged = setup({ challengeObserved: true });
    challenged.probes.push(true, true);
    const opened = await challenged.open();
    assert.deepEqual(await challenged.sessions.close(opened.id, 'sess'), { verificationCleared: true });
});

test('screensaver keepalive and window raise follow the session lifetime', async () => {
    const f = setup({ challengeObserved: true, fallback: false });
    const { id, session } = await f.open();
    await until(() => f.events.includes('raise'), 'raise');
    assert.equal(f.events.indexOf('ss:start') < f.events.indexOf('ss:poke'), true);
    assert.ok(f.events.indexOf('ss:poke') < f.events.indexOf('raise'));
    f.sessions.attach({ close() {} }, ticket, f.bridge, session);
    await until(() => f.events.filter(event => event === 'raise').length === 2, 'raise on reconnect');
    assert.equal(f.events.filter(event => event === 'ss:start').length, 2);
    assert.equal(f.events.includes('ss:stop'), false);
    await f.sessions.close(id, 'sess');
    assert.equal(f.events.includes('ss:stop'), true);
    assert.ok(f.events.indexOf('ss:stop') < f.events.indexOf('close'));
});

test('a screensaver or raise failure cannot end the session', async () => {
    const f = setup({ challengeObserved: true, fallback: false });
    f.tab.raise = async () => { throw new Error('xdotool exploded'); };
    const { session } = await f.open();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(session.ending, undefined);
    await f.sessions.closeAll('test');
});

test('the configured verification lifetime also expires before a viewer attaches', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const envKey = 'RSS_REMOTE_VIEW_VERIFICATION_MAX_MS';
    const previous = process.env[envKey];
    process.env[envKey] = '1000';
    t.after(() => {
        if (previous === undefined) delete process.env[envKey];
        else process.env[envKey] = previous;
    });
    const f = setup();
    t.after(() => f.sessions.closeAll('test cleanup'));
    const id = await f.sessions.prepare(ticket);
    const session = f.sessions.canAttach({ ...ticket, verificationId: id });
    assert.ok(session);
    t.mock.timers.tick(999);
    assert.equal(f.sessions.status(id, ticket.sessionId).active, true);
    t.mock.timers.tick(1);
    assert.ok(session.ending, 'verification should expire before the connect timeout');
    assert.deepEqual(await session.ending, { verificationCleared: false });
    assert.equal(f.sessions.status(id, ticket.sessionId).active, false);
    assert.equal(f.events.filter(event => event === 'close').length, 1);
});
