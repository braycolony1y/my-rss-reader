import assert from 'node:assert/strict';
import test from 'node:test';
import { createX11Window, markerTitleScripts } from '../src/browser/x11-window.js';

function fakeExec(handler) {
    const calls = [];
    const execFile = (command, args, options, callback) => {
        calls.push({ command, args, options });
        Promise.resolve().then(() => handler(args, calls.length)).then(
            stdout => callback(null, stdout),
            error => callback(error, '')
        );
    };
    return { execFile, calls };
}

const quiet = () => {
    const warnings = [];
    return { warn: message => warnings.push(message), debug() {}, info() {}, warnings };
};

test('finds the marked window, activates, maximizes, and restores the title', async () => {
    const exec = fakeExec(args => args[0] === 'search' ? '1234\n' : '');
    const logger = quiet();
    const x11 = createX11Window({
        execFile: exec.execFile, logger, env: { DISPLAY: ':7', PATH: '/bin', SECRET: 'no' }, newMarker: () => 'rss-verify-0a1b2c3d'
    });
    const order = [];
    const raised = await x11.raise({
        setMarker: async marker => { order.push(['set', marker]); },
        clearMarker: async marker => { order.push(['clear', marker]); }
    });
    assert.equal(raised, true);
    assert.deepEqual(order, [['set', 'rss-verify-0a1b2c3d'], ['clear', 'rss-verify-0a1b2c3d']]);
    assert.deepEqual(exec.calls.map(call => call.args), [
        ['search', '--name', 'rss-verify-0a1b2c3d'],
        ['windowactivate', '--sync', '1234'],
        ['windowsize', '1234', '100%', '100%'],
        ['windowmove', '1234', '0', '0']
    ]);
    for (const call of exec.calls) {
        assert.equal(call.command, 'xdotool');
        assert.equal(call.options.timeout, 3000);
        assert.equal(call.options.env.DISPLAY, ':7');
        assert.equal(call.options.env.SECRET, undefined);
    }
    assert.deepEqual(logger.warnings, []);
});

test('polls for the marked window until it appears, then gives up quietly', async () => {
    let clock = 0;
    let searches = 0;
    const exec = fakeExec(args => {
        if (args[0] !== 'search') return '';
        searches++;
        if (searches < 3) throw Object.assign(new Error('no match'), { code: 1 });
        return '99\n';
    });
    const logger = quiet();
    const common = { execFile: exec.execFile, logger, now: () => clock, sleep: async ms => { clock += ms; }, newMarker: () => 'rss-verify-00000000' };
    assert.equal(await createX11Window(common).raise({ setMarker: async () => {}, clearMarker: async () => {} }), true);
    assert.equal(searches, 3);

    clock = 0;
    const never = fakeExec(() => { throw Object.assign(new Error('no match'), { code: 1 }); });
    const missingWindow = createX11Window({ ...common, execFile: never.execFile });
    let cleared = false;
    assert.equal(await missingWindow.raise({ setMarker: async () => {}, clearMarker: async () => { cleared = true; } }), false);
    assert.equal(cleared, true);
    assert.ok(never.calls.every(call => call.args[0] === 'search'));
    assert.match(logger.warnings.at(-1), /Could not find/);
});

test('degrades gracefully when xdotool is missing', async () => {
    const exec = fakeExec(() => { throw Object.assign(new Error('spawn xdotool ENOENT'), { code: 'ENOENT' }); });
    const logger = quiet();
    const x11 = createX11Window({ execFile: exec.execFile, logger });
    let marked = 0;
    const hooks = { setMarker: async () => { marked++; }, clearMarker: async () => {} };
    assert.equal(await x11.raise(hooks), false);
    assert.equal(x11.missing, true);
    assert.equal(await x11.raise(hooks), false);
    assert.equal(marked, 1);
    assert.equal(exec.calls.length, 1);
    assert.equal(logger.warnings.length, 1);
});

test('an activation failure still tries to stack the window and never throws', async () => {
    const exec = fakeExec(args => {
        if (args[0] === 'search') return '5\n6\n';
        if (args[0] === 'windowactivate') throw new Error('timed out');
        return '';
    });
    const logger = quiet();
    const x11 = createX11Window({ execFile: exec.execFile, logger, newMarker: () => 'rss-verify-ffffffff' });
    assert.equal(await x11.raise({ setMarker: async () => {}, clearMarker: async () => {} }), true);
    assert.deepEqual(exec.calls.map(call => call.args[0]), ['search', 'windowactivate', 'windowraise', 'windowsize', 'windowmove']);
    assert.ok(exec.calls.slice(1).every(call => call.args.includes('5')));
    assert.match(logger.warnings[0], /windowactivate failed/);

    const failing = createX11Window({ execFile: exec.execFile, logger });
    assert.equal(await failing.raise({
        setMarker: async () => { throw new Error('page gone'); }, clearMarker: async () => { throw new Error('still gone'); }
    }), false);
});

test('marker title scripts add and remove only the exact prefix', () => {
    const { set, clear } = markerTitleScripts('rss-verify-0a1b2c3d');
    const document = { title: 'Just a moment...' };
    new Function('document', `return ${set}`)(document);
    assert.equal(document.title, '[rss-verify-0a1b2c3d] Just a moment...');
    new Function('document', `return ${set}`)(document);
    assert.equal(document.title, '[rss-verify-0a1b2c3d] Just a moment...');
    new Function('document', `return ${clear}`)(document);
    assert.equal(document.title, 'Just a moment...');
    new Function('document', `return ${clear}`)(document);
    assert.equal(document.title, 'Just a moment...');
});
