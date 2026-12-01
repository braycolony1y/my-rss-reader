import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isActiveArticleSession, isVerificationPage, readWithHumanVerification } from '../src/opencli-reader.js';

const blocked = { title: 'Verifying the device', contentHtml: '<p>The requested content will be available after verification.</p>' };
const article = { title: 'Report', contentHtml: '<p>A complete report.</p>' };

test('reader worker reports startup errors and exits with status 1', async () => {
    const worker = fileURLToPath(new URL('../src/opencli-reader.js', import.meta.url));
    await assert.rejects(promisify(execFile)(process.execPath, [worker, '--reader-pool-worker', 'invalid-origin']), {
        code: 1,
        stderr: 'Invalid OpenCLI reader worker origin\n'
    });
});

test('only a live session for the exact article may wait for verification', () => {
    const session = { url: 'https://example.com/a', lastSeen: 1000 };
    assert.equal(isActiveArticleSession(session, session.url, 2000), true);
    assert.equal(isActiveArticleSession(session, 'https://example.com/b', 2000), false);
    assert.equal(isActiveArticleSession(undefined, session.url, 2000), false);
    assert.equal(isActiveArticleSession(session, session.url, 4001), false);
    assert.equal(isVerificationPage(article), false);
    assert.equal(isVerificationPage(blocked), true);
    assert.equal(isVerificationPage({ contentHtml: '<p>Verification</p>', diagnostics: { frames: [{ src: 'https://geo.captcha-delivery.com/captcha/' }] } }), true);
});

function fakePage(results) {
    return {
        closed: false, focused: false,
        async evaluate() { return results.shift() || blocked; },
        async cdp() { this.focused = true; },
        async wait() { assert.equal(this.closed, false); },
        async closeWindow() { this.closed = true; }
    };
}
const read = page => page.evaluate('extract');

test('background CAPTCHA leaves tab cleanup to the owning reader pool', async () => {
    const page = fakePage([blocked]);
    await assert.rejects(readWithHumanVerification(read, page, {}, () => false), /verification blocked/);
    assert.equal(page.closed, false);
    assert.equal(page.focused, false);
});

test('the active article waits without selecting its tab and then resumes', async () => {
    const page = fakePage([blocked, blocked, article]);
    let prompts = 0;
    const events = [];
    const result = await readWithHumanVerification(read, page, {}, () => {
        assert.equal(page.closed, false);
        prompts++;
        return true;
    }, {
        onHumanWaitEnd: () => events.push('finished')
    });
    assert.equal(result, article);
    assert.equal(prompts, 2);
    assert.deepEqual(events, ['finished']);
    assert.equal(page.focused, false);
    assert.equal(page.closed, false);
});

test('a challenged navigation waits on the same tab before extracting', async () => {
    const page = fakePage([blocked, article, blocked, article]);
    let navigations = 0;
    let waitsEnded = 0;
    page.getActivePage = () => 'known-target';
    page.goto = async () => {
        navigations++;
        throw new Error('Navigation did not become usable: Just a moment…');
    };
    const readPage = async guarded => {
        await guarded.goto('https://publisher.example/article');
        return guarded.evaluate('extract');
    };
    const result = await readWithHumanVerification(readPage, page, {}, () => true, {
        onHumanWaitEnd: () => waitsEnded++
    });
    assert.equal(result, article);
    assert.equal(navigations, 1);
    assert.equal(page.focused, false);
    assert.equal(waitsEnded, 2);
});

test('leaving the article during verification rejects without closing the shared source tab', async () => {
    const page = fakePage([blocked]);
    let checks = 0;
    await assert.rejects(readWithHumanVerification(read, page, {}, () => ++checks === 1), /verification blocked/);
    assert.equal(page.closed, false);
    assert.equal(checks, 2);
});

test('ordinary successful reads leave the reusable tab open without consulting manual verification', async () => {
    const page = fakePage([article]);
    assert.equal(await readWithHumanVerification(read, page, {}, () => assert.fail('Unexpected CAPTCHA prompt')), article);
    assert.equal(page.closed, false);
});
