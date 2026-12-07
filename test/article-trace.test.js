import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, readdir, stat, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import vm from 'node:vm';
import express from 'express';
import { normalizeTraceUrl, parseReaderArticleUrl, redactTraceText } from '../src/diagnostics/article-url.js';
import { BACKGROUND_TRACE_FILE, createArticleTracer, createTraceWriter, TRACE_FILE, currentArticleTrace, observeArticleWork,
    traceBackgroundArticle, traceEvent, traceHttpStatus } from '../src/diagnostics/article-trace.js';
import { articleTraceMiddleware, registerArticleTiming } from '../src/diagnostics/article-http.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { createArticleReaders } from '../src/articles/readers.js';
import { createBrowserFetchQueue } from '../src/browser/fetch-queue.js';
import { registerBoardCacheRoutes } from '../src/routes/board-cache-routes.js';

const article = 'https://voz.vn/t/vinfast-mua-nha-may-san-xuat-xe-oto-tai-mexico.1303875';
const recordTo = records => ({
    write(record, onPersisted) {
        records.push(record);
        onPersisted?.();
    }
});

test('normalizes reader hashes and publisher URLs without disclosing query secrets', () => {
    for (const route of ['board', 'category/Forum', 'smart/top']) {
        const input = `https://rss.cht.edu.vn/#${route}?article=${encodeURIComponent(article + '/page-7?token=hidden#post-1')}`;
        assert.equal(parseReaderArticleUrl(input), article + '/page-7');
    }
    assert.equal(normalizeTraceUrl(article + '/unread'), article + '/unread');
    assert.equal(normalizeTraceUrl('https://u:pw@EXAMPLE.org:443/a.html)?id=12&token=hidden&b=private&gclid=tracking#anchor'),
        normalizeTraceUrl('https://example.org/a.html?b=private&id=12'));
    assert.notEqual(normalizeTraceUrl('https://example.org/?story=alpha'), normalizeTraceUrl('https://example.org/?story=beta'));
    assert.doesNotMatch(normalizeTraceUrl('https://example.org/?story=private&sig=secret'), /private|secret/);
    assert.equal(parseReaderArticleUrl('https://rss.example/#board?article=%QQ'), '');
    assert.equal(parseReaderArticleUrl('file:///var/log/secret'), '');
});

test('records timed spans, HTTP and background correlation without storing private fields', async () => {
    const records = [], logs = [];
    const writer = recordTo(records);
    const tracer = createArticleTracer('/unused', { writer, backgroundWriter: writer, log: line => logs.push(line) });
    const trace = tracer.start(article + '?token=query-secret', { lane: 'p0', userInitiated: true, headers: { cookie: 'cookie-secret' } });
    await trace.run(async () => {
        await assert.rejects(observeArticleWork('strategy', { strategy: 'direct' }, async () => {
            traceHttpStatus(403);
            throw new Error('HTTP 403 https://a.test/path?private=raw-value\nAuthorization: Bearer header-secret');
        }), /HTTP 403/);
        const strategy = await observeArticleWork('strategy', { strategy: 'cloudflare' }, async () => {
            traceHttpStatus(200);
            traceEvent('browser.page-fetch', { finalUrl: `${article}/?page=2&token=redirect-secret` });
            return 'html';
        });
        assert.equal(strategy, 'html');
        await traceBackgroundArticle(article, { lane: 'p2', source: 'prefetch' }, async () => {
            assert.notEqual(currentArticleTrace().id, trace.id);
            return { fetchStrategy: 'opencli', content: 'nội dung' };
        });
    });
    trace.finish({ winner: 'cloudflare', status: 200, bytes: 4 });
    trace.finish({ winner: 'duplicate' });
    assert.equal(records.length, 2);
    assert.equal(logs.length, 2);
    assert.equal(records[0].parentTraceId, trace.id);
    assert.equal(records[0].foregroundTraceId, trace.id);
    assert.equal(records[1].events.find(event => event.name === 'browser.page-fetch').finalUrl, `${article}/?page=2`);
    assert.equal(records[0].response.bytes, Buffer.byteLength('nội dung'));
    assert.equal(records[1].url, records[0].url);
    const attempts = records[1].events.filter(event => event.name === 'strategy');
    assert.deepEqual(attempts.map(event => [event.status, event.challenge, event.outcome]), [[403, true, 'error'], [200, false, 'ok']]);
    assert.ok(attempts.every(event => event.durationMs >= 0 && event.atMs >= 0));
    assert.doesNotMatch(JSON.stringify(records) + logs, /query-secret|cookie-secret|header-secret|raw-value/);
    assert.doesNotMatch(redactTraceText('Cookie: cookie-secret; x=y\n"access_token":"raw-secret" https%3A%2F%2Fexample.org%2F%3Ftoken%3Dencoded-secret'),
        /cookie-secret|raw-secret|encoded-secret/);
});

test('keeps fast foreground traces and only selected background traces in separate files', async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'article-trace-retention-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const setting = 'RSS_ARTICLE_TRACE_BACKGROUND_SLOW_MS';
    const original = process.env[setting];
    delete process.env[setting];
    t.after(() => {
        if (original === undefined) delete process.env[setting];
        else process.env[setting] = original;
    });
    const writer = createTraceWriter(path.join(dir, TRACE_FILE));
    const backgroundWriter = createTraceWriter(path.join(dir, BACKGROUND_TRACE_FILE), { maxBytes: 1024 });
    const logs = [];
    const tracer = createArticleTracer(dir, { writer, backgroundWriter, log: line => logs.push(line) });
    let clock = 0;
    t.mock.method(performance, 'now', () => clock);
    const record = (source, { lane = 'p3', elapsed = 0, outcome = 'ok', challenge = false } = {}) => {
        const trace = tracer.start(article, { lane, source });
        if (challenge) trace.event('strategy', { challenge: true });
        clock += elapsed;
        trace.finish({ outcome });
        return trace.id;
    };
    const foreground = record('article-route', { lane: 'p0' });
    const ignored = [
        record('ingest-prefetch', { outcome: 'cache hit' }),
        record('voz-archive-crawl'),
        record('auto-cache', { lane: 'p4', elapsed: 4999 })
    ];
    const retained = [
        record('auto-cache', { lane: 'p4', elapsed: 5000 }),
        record('voz-cache-refresh', { outcome: 'error' }),
        record('ingest-prefetch', { challenge: true })
    ];
    await Promise.all([writer.flush(), backgroundWriter.flush()]);
    const load = async file => (await readFile(path.join(dir, file), 'utf8')).trim().split('\n').map(line => JSON.parse(line).id);
    assert.deepEqual(await load(TRACE_FILE), [foreground]);
    assert.deepEqual([...(await load(BACKGROUND_TRACE_FILE + '.1')), ...(await load(BACKGROUND_TRACE_FILE))], retained);
    assert.equal(logs.length, 4);
    assert.ok([foreground, ...retained].every(id => logs.some(line => line.includes(id))));
    assert.ok(ignored.every(id => logs.every(line => !line.includes(id))));

    const configured = [];
    process.env[setting] = '50';
    const configuredTracer = createArticleTracer(dir, { backgroundWriter: recordTo(configured), log() {} });
    const fast = configuredTracer.start(article, { lane: 'p3' });
    clock += 49;
    fast.finish({ outcome: 'ok' });
    const slow = configuredTracer.start(article, { lane: 'p3' });
    clock += 50;
    slow.finish({ outcome: 'ok' });
    assert.deepEqual(configured.map(trace => trace.id), [slow.id]);
});

test('background trace bookkeeping preserves the task result and original error', async () => {
    const background = [];
    const tracer = createArticleTracer('/unused', {
        backgroundWriter: recordTo(background), backgroundSlowMs: 0, log() {}
    });
    const foreground = tracer.start(article, { lane: 'p0' });
    const result = { content: { text: 'non-string' } };
    const options = { lane: 'p3', source: 'test' };
    assert.equal(await foreground.run(() => traceBackgroundArticle(article, options, () => result)), result);
    assert.equal(background[0].response.bytes, undefined);
    assert.equal(background[0].response.outcome, 'ok');

    const broken = createArticleTracer('/unused', { backgroundWriter: { write() { throw new Error('write failed'); } } });
    const caller = broken.start(article, { lane: 'p0' });
    const error = new Error('article failed');
    assert.equal(await caller.run(() => traceBackgroundArticle(article, options, () => result)), result);
    await assert.rejects(caller.run(() => traceBackgroundArticle(article, options, () => { throw error; })), actual => actual === error);
});

test('an aborted request retains the time already spent waiting', () => {
    const records = [];
    const tracer = createArticleTracer('/unused', { writer: { write: value => records.push(value) }, log() {} });
    const trace = tracer.start(article, { lane: 'p0' });
    const end = trace.span('queue.wait', { queue: 'shared browser' });
    trace.finish({ outcome: 'aborted' });
    end({ outcome: 'started' });
    const wait = records[0].events.find(event => event.name === 'queue.wait');
    assert.equal(wait.disposition, 'incomplete');
    assert.ok(wait.durationMs >= 0);
    assert.equal(wait.outcome, undefined);
});

test('rotates to two bounded private files and recovers a torn line', async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'article-trace-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, TRACE_FILE);
    await writeFile(file, '{"torn"', { mode: 0o600 });
    const writer = createTraceWriter(file, { maxBytes: 75 });
    writer.write({ serial: 0 });
    await writer.flush();
    assert.match(await readFile(file, 'utf8'), /\n\{"serial":0\}\n$/);
    for (let serial = 1; serial <= 20; serial++) writer.write({ serial, data: 'abcdefghijklmn' });
    await writer.flush();
    assert.deepEqual((await readdir(dir)).sort(), [TRACE_FILE, TRACE_FILE + '.1']);
    const last = await readFile(file, 'utf8');
    assert.equal(JSON.parse(last.trim().split('\n').at(-1)).serial, 20);
    for (const filename of [file, file + '.1']) {
        const info = await stat(filename);
        assert.ok(info.size <= 75);
        assert.equal(info.mode & 0o777, 0o600);
    }
    const persisted = [];
    const unavailable = createTraceWriter(path.join(file, 'invalid'));
    unavailable.write({ serial: 21 }, () => persisted.push(21));
    await unavailable.flush();
    assert.deepEqual(persisted, []);

    const limited = createTraceWriter(file, { maxPending: 1, maxBytes: 75 });
    limited.write({ serial: 22 }, () => persisted.push(22));
    limited.write({ serial: 23 }, () => persisted.push(23));
    limited.write({ serial: 24, userInitiated: true }, () => persisted.push(24));
    await limited.flush();
    assert.deepEqual(persisted, [22, 24]);
});

test('queued OpenCLI jobs retain their own trace and a join identifies the owning trace', async () => {
    const records = [], background = [];
    const tracer = createArticleTracer('/unused', { writer: recordTo(records), backgroundWriter: recordTo(background), log() {} });
    const first = tracer.start(article + '/page-2', { lane: 'p2' });
    const second = tracer.start(article + '?page=2', { lane: 'p0' });
    const join = tracer.start(article + '?page=2', { lane: 'p0' });
    const queue = createBrowserFetchQueue();
    let release;
    const a = first.run(() => queue.run('first', () => new Promise(resolve => { release = resolve; }), 2));
    const b = second.run(() => queue.run('second', () => currentArticleTrace()?.id, 0, { origin: 'https://voz.vn' }));
    const c = join.run(() => queue.run('second', () => assert.fail('joined the existing job'), 0));
    const d = join.run(() => queue.run('first', () => assert.fail('joined the background job'), 0));
    assert.deepEqual(queue.state(), { active: 1, pending: 1 });
    await Promise.resolve();
    release();
    await a;
    await d;
    assert.equal(await b, second.id);
    assert.equal(await c, second.id);
    first.finish({ status: 200 });
    second.finish({ status: 200 });
    join.finish({ status: 200 });
    assert.equal(records[0].events.find(event => event.name === 'queue.wait').active, 1);
    assert.equal(records[1].events.find(event => event.name === 'browser.queue.join').joinedTraceId, second.id);
    assert.equal(background[0].foregroundTraceId, join.id);
});

test('publisher readers record real lane and HTTP outcomes with mocked transports', async t => {
    const records = [];
    const tracer = createArticleTracer('/unused', { writer: { write: value => records.push(value) }, log() {} });
    const trace = tracer.start(article, { lane: 'p0' });
    t.mock.method(globalThis, 'fetch', async url => url === article
        ? new Response('Checking your browser', { status: 403 })
        : new Response('<article>Publisher content</article>', { status: 200 }));
    const readers = createArticleReaders({ CF_PROXY_BASE: 'https://proxy.invalid/?url=' });
    await trace.run(async () => {
        await assert.rejects(readers.fetchArticleHtmlByStrategy('direct', article), { code: 'PUBLISHER_VERIFICATION' });
        assert.match(await readers.fetchArticleHtmlByStrategy('cloudflare', article), /Publisher content/);
    });
    trace.finish({ status: 200, winner: 'cloudflare' });
    const events = records[0].events;
    assert.deepEqual(events.filter(event => event.name === 'strategy').map(event => event.status), [403, 200]);
    assert.equal(events.filter(event => event.name === 'queue.wait' && event.lane === 'p0').length, 2);
    assert.ok(events.some(event => event.name === 'cooldown' && event.outcome === 'clear'));
});

test('an authenticated archive or normal GET has one trace, and the timing endpoint requires auth', async t => {
    const records = [];
    const tracer = createArticleTracer('/unused', { writer: { write: value => records.push(value) }, log() {} });
    const app = express();
    app.use(express.json());
    app.locals.sessionAuth = { verify: req => req.get('cookie') === 'session=test', renew() {}, hasLegacy: () => false };
    registerBoardCacheRoutes({ app, articleTracer: tracer, boardCache: {
        managed: url => url.includes('page=2'),
        articlePage: url => ({ url, content: 'retained', cached: true })
    } });
    app.get('/api/article-content', authMiddleware, articleTraceMiddleware(tracer), (req, res) => {
        res.json({ url: req.query.url, error: 'source unavailable' });
    });
    registerArticleTiming(app, tracer);
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise(resolve => server.close(resolve)));
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    const auth = { Cookie: 'session=test' };
    const open = (url, extra = {}) => fetch(origin + '/api/article-content?' + new URLSearchParams({ url, ...extra }), { headers: auth });
    const archive = await open(article + '?page=2', { prefetch: '1', threadPage: '1' });
    assert.ok((await archive.json()).cached);
    assert.ok(archive.headers.get('X-Article-Trace-Id'));
    assert.equal(records.length, 0);
    const reading = await open(article + '?page=2', { threadPage: '1' });
    assert.ok((await reading.json()).cached);
    const regular = await open(article);
    assert.equal((await regular.json()).error, 'source unavailable');
    assert.equal(records.length, 2);
    assert.equal(records[0].response.winner, 'cache');
    assert.equal(records[0].lane, 'p0');
    assert.equal(records[0].url, article + '?page=2');
    assert.deepEqual(records[0].aliases, [article]);
    assert.equal(records[1].response.status, 200);
    assert.equal(records[1].response.outcome, 'error');
    assert.ok(records[1].response.bytes > 0);
    const id = reading.headers.get('X-Article-Trace-Id');
    assert.equal(id, records[0].id);
    const post = (headers, extra) => fetch(origin + '/api/diagnostics/article-timing', {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: article, id, renderMs: 350, outcome: 'rendered', ...extra })
    });
    assert.equal((await post({})).status, 401);
    assert.equal((await post(auth, { outcome: 'raw cookie/session' })).status, 400);
    assert.equal((await post(auth, { error: 'Cookie: private' })).status, 204);
    assert.equal(records[2].id, id);
    assert.equal(records[2].error, undefined);
});

test('browser beacon observes the active first render frame and sends once', async () => {
    const code = await readFile(new URL('../public/js/article/overlay-request.js', import.meta.url), 'utf8');
    const frames = [], reports = [];
    let time = 0;
    const context = vm.createContext({
        performance: { now: () => time }, document: { visibilityState: 'visible' },
        requestAnimationFrame: fn => frames.push(fn), setTimeout, clearTimeout,
        fetch(url, options) { reports.push({ endpoint: url, ...JSON.parse(options.body) }); return Promise.resolve(); }
    });
    const request = vm.runInContext(code + '\nReaderOverlayRequest', context);
    const timing = request.timing(article);
    timing.response({ headers: { get: () => 'test-trace-id' } });
    time = 100;
    timing.downloaded();
    const app = { articleOverlayOpen: true, overlayRequestId: 'id', overlayContent: '<p>Rendered</p>', $nextTick: fn => fn() };
    time = 125;
    timing.render(app, 'id', 'rendered');
    frames.shift()();
    time = 145;
    frames.shift()();
    timing.error('aborted');
    assert.deepEqual(reports, [{ endpoint: "/api/diagnostics/article-timing", url: article, id: 'test-trace-id', outcome: 'rendered', clientTotalMs: 145, downloadMs: 100, firstContentMs: 125, renderMs: 145 }]);
});
