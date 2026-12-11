import { verifyArticleCardStyleOwnership } from './helpers/article-card-style-contract.js';
import { inspectClientContract } from './helpers/frontend-refactor/contract.js';
import { readReaderClientSource, readReaderHtml } from './helpers/reader-source.js';
import { readServerSource } from './helpers/server-source.js';
import { registerArticleRoutes } from '../src/routes/article-routes.js';
import { createArticleCache } from '../src/articles/cache.js';
import { createArticleTracer, traceEvent } from '../src/diagnostics/article-trace.js';
import { markUnavailableSmartSources } from '../src/ranking/story-views.js';
import { once } from 'node:events';
import express from 'express';
import test from 'node:test';
import assert from 'node:assert/strict';

const server = readServerSource();
const script = readReaderClientSource();
const html = readReaderHtml();

test('cache clearing stays available except for confirmed deleted-source snapshots', () => {
    const routeStart = server.indexOf("app.post('/api/clear-article-cache'");
    assert.notEqual(routeStart, -1);
    const routeBody = server.slice(routeStart, server.indexOf('\nasync function buildDeletedSourceResponse', routeStart));
    assert.match(server, /async function isProtectedDeletedSourceSnapshot\(url\)/);
    assert.match(server, /exactCachedArticle\?\.sourceDeleted === true/);
    assert.match(server, /threadCachedArticle\?\.sourceDeleted === true/);
    assert.match(routeBody, /await isProtectedDeletedSourceSnapshot\(url\)/);
    assert.match(routeBody, /status\(403\)/);
    assert.match(routeBody, /Deleted-source snapshots are protected from cache clearing/);
    assert.match(routeBody, /await deleteCachedArticle\(url\)/);
    assert.match(script, /async clearArticleCache\(\)/);
    assert.match(script, /if \(app\.overlayArticle\.sourceDeleted\) \{[\s\S]*protected and cannot be refreshed/);
    assert.match(html, /x-show="overlayFetchedFromCache && overlayArticle && !overlayArticle\.sourceDeleted"[\s\S]*@click="clearArticleCache"/);
});

test('reader-method rejection stays available except for confirmed deleted-source snapshots', async () => {
    const endpointStart = server.indexOf("app.get('/api/article-content'");
    assert.notEqual(endpointStart, -1);
    const endpointPrefix = server.slice(endpointStart, server.indexOf('const requestedStrategy', endpointStart));
    assert.match(endpointPrefix, /const hasProtectedDeletedSnapshot = await isProtectedDeletedSourceSnapshot\(requestedUrl\)/);
    assert.match(endpointPrefix, /hasMethodRejection && hasProtectedDeletedSnapshot/);
    assert.match(endpointPrefix, /status\(403\)/);
    assert.match(endpointPrefix, /Deleted-source snapshots are protected from reader-method rejection/);
    assert.match(endpointPrefix, /shouldRevalidateProtectedSnapshot[\s\S]*clearUnavailableSourceUrl\(requestedUrl\)/);
    assert.match(endpointPrefix, /if \(hasProtectedDeletedSnapshot && !shouldRevalidateProtectedSnapshot\)[\s\S]*buildDeletedSourceResponse\(requestedUrl\)/);
    assert.match(server, /const rejectedStrategy = String\(req\.query\.reject \|\| ''\)\.trim\(\)/);
    assert.match(server, /String\(req\.query\.exclude \|\| ''\)\.split\(','\)/);
    assert.match(server, /recordArticleFetchOutcome\(hostname, rejectedStrategy, false, 'Rejected by user'\)/);
    assert.match(script, /async rejectAndTryNextArticleMethod\(\)/);
    assert.match(script, /if \(this\.overlayArticle\.sourceDeleted\) \{[\s\S]*protected and cannot reject reader methods/);
    assert.match(html, /x-show="overlayArticle && !overlayArticle\.sourceDeleted"[\s\S]*@click="rejectAndTryNextArticleMethod\(\)"/);
    assert.match(html, /overlayRejectedStrategies\.includes\(strategy\)/);

    let handleArticleContent;
    const records = [];
    const tracer = createArticleTracer('/unused', { writer: { write: record => records.push(record) } });
    const snapshot = { url: 'https://example.test/deleted', sourceDeleted: true,
        deletionConfirmationVersion: 2, deletionConfirmedBy: ['direct', 'cloudflare'] };
    registerArticleRoutes({
        app: { get(route, ...handlers) { if (route === '/api/article-content') handleArticleContent = handlers.at(-1); }, post() {} },
        progress: { activeForegroundRequests: 0 },
        articleReaderSessions: new Map(),
        updateArticleFetchProgress() {},
        finishArticleFetchProgress() {},
        isProtectedDeletedSourceSnapshot: async () => true,
        getLastKnownCachedArticle: async () => snapshot,
        buildDeletedSourceResponse: async () => snapshot
    });
    for (const reject of [undefined, 'direct']) {
        const trace = tracer.start(snapshot.url, { lane: 'p0' });
        const response = {
            statusCode: 200,
            status(code) { this.statusCode = code; return this; },
            json(body) { this.body = body; }
        };
        await trace.run(() => handleArticleContent({ query: { url: snapshot.url, ...(reject && { reject }) } }, response));
        trace.finish({ status: response.statusCode });
        assert.equal(response.statusCode, reject ? 403 : 200);
        if (reject) assert.match(response.body.error, /protected from reader-method rejection/);
        else assert.equal(response.body, snapshot);
        assert.ok(records.at(-1).events.some(event => event.name === 'snapshot.check' && event.outcome === 'ok'));
    }
});

test('ordinary articles need two independent deletion signals before a tombstone is created', () => {
    const endpointStart = server.indexOf("app.get('/api/article-content'");
    const endpointEnd = server.indexOf('\nasync function parseArticleHtmlContent', endpointStart);
    const endpoint = server.slice(endpointStart, endpointEnd);
    assert.match(server, /return !isVozThreadUrl\(url\)/);
    assert.match(endpoint, /const deletionEvidence = new Set\(\)/);
    assert.match(endpoint, /deletionEvidence\.size >= 2/);
    assert.match(endpoint, /deletionConfirmedBy: \[\.\.\.deletionEvidence\]/);
    assert.match(server, /shouldRevalidateUnconfirmedArticle/);
    assert.match(server, /protectedDeletedSnapshot\.deletionConfirmedBy\.length < 2/);
});

test('Techmeme related links and X cards survive shared article cleaning', () => {
    assert.match(server, /isTechmemeStory/);
    assert.match(server, /\.techmeme-x-posts, \.techmeme-primary-article/);
    assert.match(server, /if \(!isTechmemeStory\) \{/);
    assert.match(server, /node\.closest\('\.techmeme-x-posts'\)\.length > 0/);
    assert.match(html, /\.theme-glass-light \.article-rendered-content \.techmeme-x-posts/);
    assert.match(html, /\.techmeme-x-post__profile/);
    assert.match(html, /\.article-rendered-content \.techmeme-x-post__profile-image \{[\s\S]*margin: 0 !important;[\s\S]*object-fit: cover;[\s\S]*box-shadow: none;/);
    assert.match(html, /\.article-rendered-content \.techmeme-x-post__body:only-child \{[\s\S]*grid-column: 1 \/ -1;/);
    assert.doesNotMatch(html, /\.techmeme-x-post__avatar/);
    assert.match(html, /class="article-primary-source-badge flex items-center/);
    assert.match(html, /\.theme-glass-light \.article-primary-source-badge \{[\s\S]*background: rgba\(255, 255, 255, 0\.72\) !important/);
    assert.doesNotMatch(html, /class="[^"]*bg-sky-950\/75[^"]*"/);
});

test('deleted VOZ pagination serves the exact cached page instead of page one', () => {
    const functionStart = server.indexOf('async function buildDeletedSourceResponse');
    const functionEnd = server.indexOf('\n// --- ARTICLE CONTENT EXTRACTION ENDPOINT ---', functionStart);
    const functionBody = server.slice(functionStart, functionEnd);

    assert.match(functionBody, /const requestedCacheUrl = normalizeArticleSourceUrl\(url\)/);
    assert.match(functionBody, /const requestedVozPage = getVozThreadPageNumber\(requestedCacheUrl\)/);
    assert.match(functionBody, /const isSpecificVozPage = requestedVozPage !== null && requestedVozPage > 1/);
    assert.match(functionBody, /const snapshotUrl = isSpecificVozPage \? requestedCacheUrl : baseUrl/);
    assert.match(functionBody, /getLastKnownCachedArticle\(snapshotUrl\)/);
    assert.match(server, /async function getArchivedVozPaginationSeed\(baseUrl\)/);
    assert.match(server, /!cached\.content\.includes\(DELETED_SOURCE_TOMBSTONE\)/);
    assert.match(functionBody, /getArchivedVozPaginationSeed\(baseUrl\)/);
    assert.match(functionBody, /alignVozPaginationToRequestedPage/);
    assert.match(functionBody, /cacheArticleResult\(snapshotUrl, preserved\)/);
    assert.match(functionBody, /url: snapshotUrl/);
});

test('deleted articles stay in lists and keep the reader open with an unavailable notice', () => {
    const lead = { link: 'https://news.example/lead', title: 'Lead article' };
    const related = { link: 'https://news.example/related', title: 'Related article' };
    const visible = { link: 'https://news.example/visible', title: 'Available article' };
    const story = { ...lead, relatedArticles: [related, visible] };
    const unavailable = new Set([lead.link, related.link]);
    assert.deepEqual(markUnavailableSmartSources(story, unavailable), {
        ...lead, sourceDeleted: true, sourceDeletedHasCache: false,
        relatedArticles: [{ ...related, sourceDeleted: true, sourceDeletedHasCache: false }, visible]
    });
    assert.equal(story.relatedArticles[0].sourceDeleted, undefined);
    const start = script.indexOf('applyOverlayArticleData(data, fallbackArticle');
    const end = script.indexOf('checkVozThreadPosition()', start);
    const body = script.slice(start, end);
    assert.doesNotMatch(body, /this\.articles\s*=.*filter|closeArticleOverlay\(\{ closeAll: true \}\)/);
    assert.match(body, /fallbackArticle\?\.title \|\| this\.overlayArticle\.title \|\| data\.title/);
});

test('canonical publisher URLs cannot be overwritten by their malformed request form', async () => {
    const endpointStart = server.indexOf("app.get('/api/article-content'");
    const endpointEnd = server.indexOf('\nasync function parseArticleHtmlContent', endpointStart);
    const endpoint = server.slice(endpointStart, endpointEnd);
    assert.match(endpoint, /let url = normalizeArticleSourceUrl\(requestedUrl\)/);
    assert.match(server, /async function fetchArticleHtmlByStrategy\(strategy, url\) \{\s*url = normalizeArticleSourceUrl\(url\)/);
    assert.match(server, /async function fetchParsedArticleByStrategy\(strategy, url,[\s\S]{0,120}\{\s*(?:if \(isRedditUrl\(url\)\) return null;\s*)?url = normalizeArticleSourceUrl\(url\)/);

    const publisher = 'https://example.com/story.tpo?edition=1';
    const malformed = 'https://example.com/story.tpo)?edition=1#section';
    const wrapper = 'https://news.google.com/read/test-article';
    const resolved = [], cacheReads = [], fetched = [], cacheWrites = [];
    let traceRecord;
    const tracer = createArticleTracer('/unused', { writer: { write: record => traceRecord.resolve(record) } });
    let handleArticleContent;
    registerArticleRoutes({
        app: {
            get(route, ...handlers) {
                if (route === '/api/article-content') handleArticleContent = handlers.at(-1);
            },
            post() {}
        },
        progress: { activeForegroundRequests: 0 },
        articleReaderSessions: new Map(),
        updateArticleFetchProgress() {},
        finishArticleFetchProgress() {},
        isProtectedDeletedSourceSnapshot: async () => false,
        resolveGoogleNewsUrl: async url => { resolved.push(url); return publisher; },
        getCachedArticle: async url => { cacheReads.push(url); return null; },
        getArticleFetchPolicy: async () => ({
            availableStrategies: ['jina'], allAvailableStrategies: ['jina'], strategyOrder: ['jina']
        }),
        getArticleFetchPreferences: async () => ({}),
        fetchViaJina: async url => {
            fetched.push(url);
            return { title: 'Publisher story', content: '<p>Publisher story body.</p>' };
        },
        expandArticleResultForSource: async (_url, result) => result,
        recordArticleFetchOutcome: async () => {},
        cacheArticleResult: async url => { cacheWrites.push(url); }
    });

    for (const url of [malformed, wrapper]) {
        traceRecord = Promise.withResolvers();
        const firstCacheRead = cacheReads.length;
        const response = {
            statusCode: 200,
            status(code) { this.statusCode = code; return this; },
            json(body) { this.body = body; }
        };
        const trace = tracer.start(url, { lane: 'p0' });
        await trace.run(() => handleArticleContent({ query: { url, threadPage: '1' } }, response));
        trace.finish({ status: response.statusCode });
        const spans = (await traceRecord.promise).events.filter(event => ['snapshot.check', 'cache.lookup'].includes(event.name));
        assert.equal(spans[0].name, 'snapshot.check');
        assert.ok(spans.slice(1).some(span => span.name === 'cache.lookup'));
        assert.equal(response.statusCode, 200, response.body?.error);
        assert.equal(response.body.error, undefined);
        assert.equal(response.body.url, publisher);
        assert.equal(cacheReads[firstCacheRead], publisher);
    }
    assert.deepEqual(resolved, [wrapper]);
    assert.deepEqual(fetched, [publisher, publisher]);
    assert.deepEqual(cacheWrites, [publisher, publisher]);
});

async function startArticleContentTest(t, { strategy = 'jina', fetchViaJina, fetchArticleHtmlByStrategy,
    parseArticleHtmlContent, write, updateArticleFetchProgress = () => {}, triggerNextFiveArticlesPrefetch = async () => [] }) {
    const records = [];
    const published = Promise.withResolvers();
    const tracer = createArticleTracer('/unused', {
        writer: { write(record) {
            records.push(record);
            if (record.events.some(event => event.name === 'cache.write')) published.resolve(record);
        } }
    });
    const rows = new Map();
    const cache = createArticleCache({
        env: { RSS_DATA: {
            cacheGet: async filename => rows.get(filename),
            cacheRemove: async filename => rows.delete(filename)
        } },
        async _writeJsonAtomic(filename, record) {
            await write(record);
            rows.set(filename, { json: JSON.stringify(record) });
        }
    });
    const app = express();
    app.locals.sessionAuth = { verify: () => true, renew() {}, hasLegacy: () => false };
    registerArticleRoutes({
        app, ...cache, cache, articleTracer: tracer,
        progress: { activeForegroundRequests: 0 },
        deletedVozThreads: new Set(),
        articleReaderSessions: new Map(),
        updateArticleFetchProgress,
        finishArticleFetchProgress() {},
        isProtectedDeletedSourceSnapshot: async () => false,
        getArticleFetchPolicy: async () => ({
            availableStrategies: [strategy], allAvailableStrategies: [strategy], strategyOrder: [strategy]
        }),
        getArticleFetchPreferences: async () => ({}),
        fetchViaJina,
        fetchArticleHtmlByStrategy,
        parseArticleHtmlContent,
        expandArticleResultForSource: async (_url, result) => result,
        recordArticleFetchOutcome: async () => {},
        triggerNextFiveArticlesPrefetch
    });
    const server = app.listen(0, '127.0.0.1');
    t.after(() => {
        server.closeAllConnections();
        return new Promise(resolve => server.close(resolve));
    });
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    return { cache, records, published: published.promise, open: (url, extra = {}) =>
        fetch(origin + '/api/article-content?' + new URLSearchParams({ url, ...extra }), {
            signal: AbortSignal.timeout(2500)
        })
    };
}

test('fresh article and equivalent joiners respond while the traced cache write is pending', { timeout: 6000 }, async t => {
    const url = 'https://example.test/pending-article';
    const content = '<p>' + 'Freshly fetched article content. '.repeat(30).trim() + '</p>';
    const fetching = Promise.withResolvers(), fetchGate = Promise.withResolvers();
    const joined = Promise.withResolvers(), variantStarted = Promise.withResolvers();
    const writing = Promise.withResolvers(), writeGate = Promise.withResolvers();
    const prefetching = Promise.withResolvers(), prefetchGate = Promise.withResolvers();
    t.after(() => {
        fetchGate.resolve();
        writeGate.resolve();
        prefetchGate.resolve();
    });
    let fetches = 0;
    const { open, cache, records, published } = await startArticleContentTest(t, {
        strategy: 'direct',
        async fetchArticleHtmlByStrategy() {
            fetches++;
            fetching.resolve();
            await fetchGate.promise;
            return `<!doctype html><html><body><article>${content}</article></body></html>`;
        },
        parseArticleHtmlContent: async (_html, url, fetchStrategy) => ({ url, title: 'Pending article', content, fetchStrategy }),
        updateArticleFetchProgress(id, stage, message) {
            if (id === 'joined' && message.includes('already being loaded')) joined.resolve();
            if (id === 'variant' && stage === 'starting') variantStarted.resolve();
        },
        async write(record) {
            writing.resolve(record);
            await writeGate.promise;
            traceEvent('db.queue', { action: 'cachePut', waitMs: 100, runMs: 1 });
        },
        async triggerNextFiveArticlesPrefetch(...args) {
            if (args[3]?.reportCacheStatus !== false) return [];
            prefetching.resolve(args);
            await prefetchGate.promise;
            return [];
        }
    });
    const nextUrl = 'https://example.test/next';
    const query = { prefetchTargets: JSON.stringify([nextUrl]) };
    const first = open(url, { ...query, requestId: 'first' });
    await fetching.promise;
    const concurrent = open(url, { ...query, requestId: 'joined' });
    await joined.promise;
    fetchGate.resolve();

    const [response, joinedResponse] = await Promise.all([first, concurrent]);
    const body = await response.json();
    const traceId = response.headers.get('X-Article-Trace-Id');
    assert.equal(response.status, 200);
    assert.equal(body.content, content, body.error);
    assert.deepEqual(await joinedResponse.json(), body);
    const record = await writing.promise;
    assert.equal(record.result.content, content);
    assert.ok(record.version > 0 && record.cachedAt > 0);
    assert.equal(body.version, undefined);
    assert.equal(body.cachedAt, undefined);
    assert.deepEqual(await prefetching.promise, [url, false, [nextUrl], { reportCacheStatus: false }]);
    assert.equal(records.some(record => record.id === traceId), false);

    const repeat = await open(url, { ...query, requestId: 'repeat', _t: '2' });
    assert.deepEqual(await repeat.json(), body);
    assert.equal(fetches, 1);
    const variant = open(url, { requestId: 'variant', description: 'Different request options' });
    await variantStarted.promise;
    const variantBody = await (await variant).json();
    assert.equal(variantBody.cached, true, variantBody.error);
    assert.equal(fetches, 1);

    writeGate.resolve();
    const trace = await published;
    const write = trace.events.find(event => event.name === 'cache.write');
    const queue = trace.events.find(event => event.name === 'db.queue');
    assert.equal(trace.id, traceId);
    assert.equal(trace.response.outcome, 'ok');
    assert.equal(write.outcome, 'ok');
    assert.equal(write.disposition, undefined);
    assert.equal(queue.action, 'cachePut');
    assert.ok(queue.atMs >= trace.response.totalMs);
    assert.ok(write.atMs + write.durationMs >= queue.atMs);
    assert.equal((await cache.getCachedArticle(url)).content, content);
    assert.equal(fetches, 1);
});

test('a rejected cache write is logged and traced after the successful article response', { timeout: 6000 }, async t => {
    const url = 'https://example.test/cache-write-failure';
    const writeGate = Promise.withResolvers();
    t.after(() => writeGate.resolve());
    const logged = t.mock.method(console, 'error', () => {});
    let failWrite = false;
    const { open, cache, records, published } = await startArticleContentTest(t, {
        fetchViaJina: async () => ({ title: 'Article', content: '<p>Article content.</p>' }),
        async write() {
            if (!failWrite) return;
            await writeGate.promise;
            throw new Error('simulated SQLite write failure');
        }
    });
    const previous = { url, title: 'Previous article', content: '<p>Previously cached content.</p>' };
    assert.equal(await cache.cacheArticleResult(url, previous), true);
    failWrite = true;
    const response = await open(url, { threadPage: '1', bypassCache: '1' });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).content, '<p>Article content.</p>');
    assert.equal(records.length, 0);
    writeGate.resolve();
    const trace = await published;
    const write = trace.events.find(event => event.name === 'cache.write');
    assert.equal(trace.response.outcome, 'ok');
    assert.equal(write.outcome, 'error');
    assert.equal(write.disposition, undefined);
    assert.match(write.error, /simulated SQLite write failure/);
    assert.deepEqual(logged.mock.calls.map(call => call.arguments), [
        ['[ARTICLE CACHE] Could not save article:', 'simulated SQLite write failure']
    ]);
    assert.equal((await cache.getCachedArticle(url)).content, previous.content);
});

test('a clear submitted after the response waits for the pending save and removes it', { timeout: 6000 }, async t => {
    const url = 'https://example.test/clear-pending-article';
    const writing = Promise.withResolvers(), writeGate = Promise.withResolvers();
    t.after(() => writeGate.resolve());
    const { open, cache, published } = await startArticleContentTest(t, {
        fetchViaJina: async () => ({ url, title: 'Article', content: '<p>Fresh content.</p>' }),
        async write() {
            writing.resolve();
            await writeGate.promise;
        }
    });
    const response = await open(url, { threadPage: '1' });
    assert.equal((await response.json()).content, '<p>Fresh content.</p>');
    await writing.promise;
    const clear = cache.deleteCachedArticle(url);
    writeGate.resolve();
    await clear;
    assert.equal((await published).events.find(event => event.name === 'cache.write').outcome, 'ok');
    assert.equal(await cache.getCachedArticle(url), null);
});

test('Google News cards fetch and route to the resolved publisher while keeping their stable original identity', () => {
    assert.match(script, /articleReaderUrl\(articleOrUrl\)[\s\S]*articleOrUrl\?\.resolvedLink \|\| articleOrUrl\?\.link \|\| articleOrUrl\?\.originalLink/);
    assert.match(script, /articleRouteUrl\(articleOrUrl\) \{[\s\S]*this\.articleReaderUrl\(articleOrUrl\)/);
    assert.match(script, /let targetUrl = this\.articleReaderUrl\(article\)/);
    assert.match(script, /this\.overlayArticle\.originalLink \|\|= this\.overlayArticle\.link/);
    assert.match(script, /this\.isGoogleNewsArticleUrl\(this\.overlayArticle\.link\)[\s\S]*this\.overlayArticle\.link = data\.url/);
    assert.match(script, /this\.updateArticleRoute\(this\.overlayArticle, true\)/);
    assert.match(script, /this\.markAsReadExplicit\(article\);\s*this\.recordRecentlyRead\(article\.link\)/);
    assert.match(server, /const search = async task => \{\s*try \{ return cleanGoogleNewsDestination\(await task\(hints\)\);/);
    assert.match(server, /await trySearch\(resolveGoogleNewsViaOpenCliSearch, /);
    assert.match(server, /'duckduckgo', 'search', query/);
});

test('publisher press-and-hold challenges are rejected and The Hill OpenCLI reads its public AMP page', () => {
    assert.match(server, /press\\s\*\(\?:&\|and\)\\s\*hold\\s\+to confirm you are a human/);
    assert.match(server, /sourceHandler\?\.getOpenCliReaderUrl\?\.\(url\)/);
    assert.match(server, /runOpenCliReader\(\{\s*url: readerCandidates\[index\]/);
});

test('device-verification pages are rejected after a source-specific OpenCLI wait', () => {
    assert.match(server, /sourceHandler\?\.getOpenCliWaitSeconds\?\.\(\)/);
    assert.match(server, /sourceHandler\?\.getOpenCliFallbackReaderUrls\?\.\(url\)/);
    assert.match(server, /OpenCLI remained on the publisher device-verification page after waiting/);
    assert.match(server, /requested content will be available after verification/);
    assert.match(server, /captcha-delivery\\\.com\\\/interstitial/);
});

test('deleted-source warning is a dedicated subdued liquid-glass alert', () => {
    assert.match(html, /x-show="!isLoadingOverlay && !overlayError && \(overlayContent \|\| \(overlayArticle && overlayArticle\.sourceDeleted\)\)"/);
    assert.match(html, /class="source-deleted-warning" role="alert" aria-live="polite"/);
    assert.match(html, /class="source-deleted-warning__icon"/);
    assert.match(html, /class="source-deleted-warning__title"/);
    assert.match(html, /\.theme-glass-light \.source-deleted-warning \{[\s\S]*backdrop-filter: blur\(24px\) saturate\(125%\)/);
    assert.match(html, /last successfully cached copy; the reader will not contact the original source again/);
    assert.match(html, /No cached copy is available, and the reader will not retry the original source/);
    assert.doesNotMatch(server, /VOZ_DELETED_WARNING_BANNER|class="voz-warning"/);
});

test('article cards keep legacy styling isolated from the light Top Story module', () => {
    verifyArticleCardStyleOwnership(html, script);
});

test('light article sections share one neutral parent surface between cards', () => {
    assert.match(html, /\.theme-glass-light \.article-overlay-panel\s*\{[^}]*background:\s*#f7f7f7 !important;[^}]*background-image:\s*none !important;[^}]*backdrop-filter:\s*none !important;/);
    assert.match(html, /\.theme-glass-light #overlay-scroll-container,\s*\.theme-glass-light \.article-rendered-content\s*\{[^}]*background-color:\s*#f7f7f7 !important;[^}]*background-image:\s*none !important;[^}]*backdrop-filter:\s*none !important;/);
    assert.match(html, /\.theme-glass-light \.voz-post\s*\{[^}]*box-shadow:[^}]*0 2px 8px -7px rgba\(15, 23, 42, 0\.35\)/);
    assert.doesNotMatch(html, /#overlay-scroll-container > \*,\s*\.article-rendered-content[\s\S]{0,160}max-width:\s*100%/);
});

test('all Alpine-bound reader settings exist before the first render', () => {
    const { descriptors } = inspectClientContract(script);
    assert.equal(descriptors.smartSourceSort.value, 'score');
    assert.deepEqual(descriptors.editFeedFetchMethods.value, []);
    assert.equal(descriptors.editFeedExcludeFromSmart.value, false);
    assert.equal(descriptors.overlayRemainingAvailable.value, false);
    assert.equal(descriptors.debugData.value, null);
    assert.equal(descriptors.overlayArticle.value, null);
    assert.deepEqual(descriptors.savedStates.value, []);
    assert.deepEqual(descriptors.boardStates.value, []);
    assert.equal(typeof descriptors.hasArticleState.value.function, 'string');
    assert.equal(typeof descriptors.isOnBoard.value.function, 'string');
    assert.match(html, /<script src="\/script\.js\?v=[^"]+"><\/script>/);
    assert.match(html, /x-for="\(item, idx\) in \(debugData\?\.prefetchQueue \|\| \[\]\)"/);
    assert.match(html, /:title="overlayArticle && hasArticleState\('savedStates', overlayArticle\) \? 'Remove from Read Later' : 'Read Later'"/);
    assert.match(html, /:title="isOnBoard\(overlayArticle\) \? 'Remove from Board' : 'Save to Board'"/);
});

test('article reader can copy rich content with images, links, and a plain-text fallback', () => {
    assert.match(html, /@click="copyArticleContent\(\)"/);
    assert.match(html, /Copy article content with images/);
    assert.match(script, /buildArticleClipboardPayload\(\)/);
    assert.match(script, /content\.querySelectorAll\('img'\)/);
    assert.match(script, /resolved\.pathname === '\/api\/proxy-image'/);
    assert.match(script, /const rawHero = this\.overlayArticle\.overlayImage \|\| this\.overlayArticle\.image/);
    assert.match(script, /!copiedImages\.some\(image => image\.src === portableHero\)/);
    assert.match(script, /'text\/html': new Blob\(\[payload\.html\]/);
    assert.match(script, /'text\/plain': new Blob\(\[payload\.text\]/);
    assert.match(script, /copyArticleHtmlLegacy\(payload\.html\)/);
    assert.match(script, /navigator\.clipboard\.writeText\(payload\.text\)/);
});

test('article reader downloads server PDFs with progress and pause controls', () => {
    assert.match(html, /@click="saveArticleAsPdf\(\)"/);
    assert.match(html, /Download PDF from server/);
    assert.match(html, /articlePdfProgress\.current/);
    assert.match(html, /@click="cancelArticlePdf\(\)"/);
    assert.match(script, /requestArticlePdf\('\/api\/article-pdf'/);
    assert.match(html, /@click="saveArticleAsPdf\(true\)"/);
    assert.match(script, /link\.href = job\.downloadUrl/);
    assert.doesNotMatch(script, /printWindow\.print\(\)/);
});
