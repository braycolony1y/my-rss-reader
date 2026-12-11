import test from 'node:test';
import assert from 'node:assert/strict';
import { createGoogleNewsDecoder, GOOGLE_NEWS_BASE_BACKOFF_MS, GOOGLE_NEWS_MAX_BACKOFF_MS } from '../src/articles/google-news-decode.js';
import { createGoogleNewsResolver } from '../src/articles/google-news.js';
import { googleNewsTransientError } from '../src/articles/google-news-decode.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const wrapper = (id = 'AU_yqL-token') => `https://news.google.com/rss/articles/${Buffer.from(id).toString('base64url')}`;
const wall = () => ({ ok: false, status: 302, url: 'https://www.google.com/sorry/index', headers: new Headers() });
const okPage = () => ({ ok: true, status: 200, url: 'https://news.google.com/articles/x', headers: new Headers(), text: async () => '' });

function resolver(overrides = {}) {
    return createGoogleNewsResolver({ env: { RSS_DATA: { get: async () => ({}), put: async () => {} } },
        decoder: { decode: async () => ({ status: false, message: 'decode failed' }) },
        fetchImpl: async () => new Response('no result'),
        execFileAsync: async () => ({ stdout: '[]' }), browserRedirect: async () => '', ...overrides });
}
// A decoder that is pausing for a Google wall, as in production.
const walledDecoder = (until, calls = []) => ({
    blockedUntil: until,
    blockRequests() { calls.push('block'); },
    decode: async () => { calls.push('decode'); return { status: false, message: 'Google News HTTP 429 backoff active' }; }
});
async function settle(service, url, done) {
    for (let i = 0; i < 40; i++) {
        await tick();
        const entry = service.googleNewsUrlCache.get(url);
        if (done(entry)) return entry;
    }
    assert.fail('background resolution did not finish');
}

test('repeated Google walls double the decoder pause up to six hours and a success resets it', async () => {
    let time = Date.now(), respond = wall;
    const decoder = createGoogleNewsDecoder({ intervalMs: 0, now: () => time, fetchImpl: async (url, options) => respond(url, options) });
    const pauses = [];
    for (let i = 0; i < 10; i++) {
        await decoder.decode(wrapper('AU_yqL-' + i));
        pauses.push(decoder.blockedUntil - time);
        time = decoder.blockedUntil;
    }
    const minutes = pauses.map(ms => ms / 60000);
    assert.deepEqual(minutes, [2, 4, 8, 16, 32, 64, 128, 256, 360, 360]);
    assert.equal(GOOGLE_NEWS_MAX_BACKOFF_MS, 6 * 60 * 60 * 1000);

    // A page that loads but yields no publisher link does not reset the streak.
    respond = okPage;
    await decoder.decode(wrapper('AU_yqL-ok'));
    assert.equal(decoder.wallStreak, 10);
    // A real decode does.
    respond = (url, options) => options?.method === 'POST'
        ? new Response(")]}'\n\n" + JSON.stringify([['wrb.fr', 'Fbv4je', JSON.stringify(['garturlres', 'https://example.com/story']), null, null, null, '1']]))
        : { ok: true, status: 200, url, headers: new Headers(), text: async () => '<div data-n-a-ts="123" data-n-a-sg="sig"></div>' };
    time = decoder.blockedUntil;
    assert.equal((await decoder.decode(wrapper('AU_yqL-real'))).decoded_url, 'https://example.com/story');
    assert.equal(decoder.wallStreak, 0);
    respond = wall;
    await decoder.decode(wrapper('AU_yqL-again'));
    assert.equal(decoder.blockedUntil - time, GOOGLE_NEWS_BASE_BACKOFF_MS);
});

test('several walls inside one pause count once', () => {
    const time = Date.now();
    const decoder = createGoogleNewsDecoder({ intervalMs: 0, now: () => time, fetchImpl: async () => okPage() });
    for (let i = 0; i < 8; i++) decoder.blockRequests();
    assert.equal(decoder.wallStreak, 1);
    assert.equal(decoder.blockedUntil, time + GOOGLE_NEWS_BASE_BACKOFF_MS);
});

test('a Retry-After longer than the doubled pause still wins', () => {
    const time = Date.now();
    const decoder = createGoogleNewsDecoder({ intervalMs: 0, now: () => time, fetchImpl: async () => okPage() });
    decoder.blockRequests('3600');
    assert.equal(decoder.blockedUntil, time + 3600000);
});

test('browser search and redirect still run while the direct decoder is walled', async () => {
    const time = Date.now(), order = [];
    const service = resolver({
        now: () => time,
        decoder: walledDecoder(time + 3600000, order),
        fetchImpl: async () => { order.push('http-search'); return new Response('no result'); },
        execFileAsync: async () => { order.push('opencli-search'); return { stdout: '[]' }; },
        browserRedirect: async () => { order.push('redirect'); return 'https://www.reuters.com/world/eu-budget/'; }
    });
    const url = wrapper();
    const hints = { title: 'EU delays budget showdown to January - Reuters', domain: 'reuters.com' };
    assert.equal(await service.resolveGoogleNewsUrl(url, hints, { backgroundResolve: true }), url);
    const entry = await settle(service, url, value => value?.resolvedUrl);
    assert.equal(entry.resolvedUrl, 'https://www.reuters.com/world/eu-budget/');
    assert.equal(entry.source, 'browser');
    // The paused decoder is not called; the search order is unchanged.
    assert.deepEqual(order, ['http-search', 'opencli-search', 'redirect']);
});

test('a browser wall pauses later browser steps for every article, separately from the decoder', async () => {
    let time = Date.now(), redirects = 0;
    const service = resolver({
        now: () => time,
        decoder: walledDecoder(time + 3600000),
        browserRedirect: async () => { redirects++; throw googleNewsTransientError('Google News HTTP 429 rate-limit wall'); }
    });
    const first = wrapper('AU_yqL-first');
    await service.resolveGoogleNewsUrl(first, {}, { backgroundResolve: true });
    await settle(service, first, value => value?.browserAttempts === 1);
    assert.equal(redirects, 1);
    assert.equal(service.browserBlockedUntil, time + 15 * 60 * 1000);

    const second = wrapper('AU_yqL-second');
    await service.resolveGoogleNewsUrl(second, {}, { backgroundResolve: true });
    for (let i = 0; i < 10; i++) await tick();
    assert.equal(redirects, 1);

    time = service.browserBlockedUntil;
    await service.resolveGoogleNewsUrl(second, {}, { backgroundResolve: true });
    await settle(service, second, value => value?.browserAttempts === 1);
    assert.equal(redirects, 2);
    // The second wall in a row doubles the browser pause.
    assert.equal(service.browserBlockedUntil, time + 30 * 60 * 1000);
});

test('an interactive open waits for the browser redirect first and returns the publisher URL', async () => {
    const time = Date.now(), order = [];
    let waited = 0;
    const service = resolver({
        now: () => time,
        decoder: walledDecoder(time + 3600000),
        fetchImpl: async () => { order.push('http-search'); return new Response('no result'); },
        execFileAsync: async () => { order.push('opencli-search'); return { stdout: '[]' }; },
        browserRedirect: async () => { order.push('redirect'); return 'https://www.reuters.com/world/story/?utm_source=google'; }
    });
    const url = wrapper();
    const resolved = await service.resolveGoogleNewsUrl(url, { domain: 'reuters.com', title: 'A sufficiently long headline' },
        { waitMs: 5000, onWait: () => waited++ });
    assert.equal(resolved, 'https://www.reuters.com/world/story/');
    assert.equal(waited, 1);
    assert.deepEqual(order, ['redirect']);
});

test('an interactive wait gives up at its deadline and the job keeps running', async () => {
    const time = Date.now();
    let release;
    const service = resolver({
        now: () => time,
        decoder: walledDecoder(time + 3600000),
        browserRedirect: () => new Promise(resolve => { release = resolve; })
    });
    const url = wrapper();
    assert.equal(await service.resolveGoogleNewsUrl(url, {}, { waitMs: 20 }), url);
    release('https://example.com/late');
    const entry = await settle(service, url, value => value?.resolvedUrl);
    assert.equal(entry.resolvedUrl, 'https://example.com/late');
});

test('a failed redirect in an interactive open still falls through to the publisher search', async () => {
    const time = Date.now(), queries = [];
    const service = resolver({
        now: () => time,
        decoder: walledDecoder(time + 3600000),
        browserRedirect: async () => '',
        fetchImpl: async url => {
            queries.push(new URL(url).searchParams.get('q'));
            return new Response('<a href="/l/?uddg=' + encodeURIComponent('https://www.reuters.com/world/found/') + '&rut=x">r</a>');
        }
    });
    const url = wrapper();
    const resolved = await service.resolveGoogleNewsUrl(url,
        { title: 'EU delays budget showdown to January - Reuters', feedIcon: 'https://www.google.com/s2/favicons?domain=reuters.com&sz=64' },
        { waitMs: 5000 });
    assert.equal(resolved, 'https://www.reuters.com/world/found/');
    assert.equal(service.googleNewsUrlCache.get(url).source, 'search');
    assert.deepEqual(queries, ['site:reuters.com "EU delays budget showdown to January"']);
});

test('publisher search reads the domain from Google s2 favicon links but never news.google.com', async () => {
    const time = Date.now(), queries = [];
    const service = resolver({
        now: () => time,
        decoder: walledDecoder(time + 3600000),
        fetchImpl: async url => { queries.push(new URL(url).searchParams.get('q')); return new Response('no result'); }
    });
    const first = wrapper('AU_yqL-a');
    await service.resolveGoogleNewsUrl(first, { title: 'A sufficiently long headline',
        feedIcon: 'https://www.google.com/s2/favicons?domain=vnexpress.net&sz=64' }, { backgroundResolve: true });
    await settle(service, first, value => value?.browserAttempts);
    assert.deepEqual(queries, ['site:vnexpress.net "A sufficiently long headline"']);

    const second = wrapper('AU_yqL-b');
    await service.resolveGoogleNewsUrl(second, { title: 'A sufficiently long headline',
        feedIcon: 'https://www.google.com/s2/favicons?domain=news.google.com&sz=64' }, { backgroundResolve: true });
    await settle(service, second, value => value?.browserAttempts);
    assert.equal(queries.length, 1);
});
