import assert from 'node:assert/strict';
import test from 'node:test';
import { createScreensaverKeepalive } from '../src/remote-view/screensaver.js';

function harness(handler = () => null) {
    const calls = [];
    const timers = [];
    const cleared = [];
    return {
        calls, timers, cleared,
        options: {
            execFile: (command, args, options, callback) => { calls.push({ command, args, options }); callback(handler(calls.length), ''); },
            setIntervalImpl: (run, delay) => { const timer = { run, delay, unref() {} }; timers.push(timer); return timer; },
            clearIntervalImpl: timer => cleared.push(timer),
            logger: { debug() {}, warn() {} }
        }
    };
}

test('deactivates once at start and then on every interval until stopped', async () => {
    const h = harness();
    const keepalive = createScreensaverKeepalive({ ...h.options, env: { DISPLAY: ':3' } });
    keepalive.start();
    keepalive.start();
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.calls[0].args, ['-deactivate']);
    assert.equal(h.calls[0].command, 'xscreensaver-command');
    assert.equal(h.calls[0].options.timeout, 3000);
    assert.equal(h.calls[0].options.env.DISPLAY, ':3');
    assert.equal(h.timers.length, 1);
    assert.equal(h.timers[0].delay, 30000);
    assert.equal(keepalive.active, true);
    h.timers[0].run();
    h.timers[0].run();
    assert.equal(h.calls.length, 3);
    await keepalive.poke();
    assert.equal(h.calls.length, 4);
    keepalive.stop();
    assert.equal(keepalive.active, false);
    assert.deepEqual(h.cleared, [h.timers[0]]);
    keepalive.stop();
    assert.equal(h.cleared.length, 1);
});

test('ignores command errors and stops for good when xscreensaver is not installed', async () => {
    const failing = harness(() => new Error('no screensaver running'));
    const keepalive = createScreensaverKeepalive(failing.options);
    keepalive.start();
    assert.equal(keepalive.active, true);
    assert.equal(await keepalive.poke(), false);
    failing.timers[0].run();
    assert.equal(failing.calls.length, 3);

    const missing = harness(() => Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    const absent = createScreensaverKeepalive(missing.options);
    absent.start();
    assert.equal(absent.active, false);
    assert.equal(await absent.poke(), false);
    absent.start();
    assert.equal(missing.calls.length, 1);
    assert.equal(missing.timers.length, 0);
});
