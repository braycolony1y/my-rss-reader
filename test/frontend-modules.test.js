import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { createReaderAssetRenderer, READER_ASSET_PATHS } from '../src/ui/reader-assets.js';
import { composeReaderPartials } from '../src/ui/reader-partials.js';

test('a failed article exposes remote verification and retries once when session status confirms clearance', async () => {
    const url = 'https://voz.vn/t/fixture.1';
    const retries = [];
    const requests = [];
    let poll;
    let cleared = false;
    const browser = vm.createContext({
        window: {}, URLSearchParams, AbortController,
        setInterval(run, ms) { assert.equal(ms, 2000); poll = run; return 1; },
        clearInterval() {}, setTimeout() { return 2; }, clearTimeout() {},
        fetch: async (endpoint, options) => {
            requests.push([endpoint, options]);
            const data = endpoint.includes('/ticket')
                ? { ticket: 'ticket', wsPath: '/api/remote-view/ws', verificationId: 'view' }
                : { enabled: true, available: true, verificationCleared: cleared };
            return { ok: true, json: async () => data };
        }
    });
    const script = readFileSync(new URL('../public/js/article/verification-notice.js', import.meta.url), 'utf8');
    vm.runInContext(script, browser);
    const notices = browser.window.ReaderPublisherVerification;
    const component = {
        articleOverlayOpen: true, isLoadingOverlay: false, overlayTryingMethod: false,
        overlayRequestId: 'failed-article', overlayProgress: { done: true }, overlayError: 'HTTP 403',
        remoteVerificationOpen: false, remoteVerificationAvailable: null, authLegacy: false,
        overlayArticle: { link: url, isCached: true }, articleContentCache: new Map([[url, {}]]),
        articleReaderUrl: article => article.link,
        openArticleOverlay: (article, options) => retries.push({ article, options })
    };
    const notice = { url, origin: 'https://voz.vn', remoteEligible: true };
    notices.apply(component, { publisherVerification: notice });
    await new Promise(resolve => setImmediate(resolve));

    const template = readFileSync(new URL('../public/components/article/verification-notice.html', import.meta.url), 'utf8');
    const wrapper = template.match(/<div x-show="([^"]+)"/)[1];
    const solve = template.match(/x-show="([^"]+)"\s+@click="ReaderPublisherVerification.openRemote\(\$data\)">Solve it here/)[1];
    const evaluate = expression => Boolean(vm.runInNewContext(expression, { ...component }));
    assert.equal(evaluate(wrapper), true);
    assert.equal(evaluate(solve), true);
    assert.equal(component.overlayProgress.requiresHumanVerification, undefined);
    notices.finishRemote(component, 'failed-article');
    assert.equal(retries.length, 0);

    await notices.openRemote(component);
    const ticket = requests.find(([endpoint]) => endpoint === '/api/remote-view/ticket');
    assert.equal(JSON.parse(ticket[1].body).url, url);
    assert.equal(component.remoteVerificationOpen, true);
    assert.equal(evaluate(solve), false);
    await poll();
    assert.equal(retries.length, 0);
    cleared = true;
    await poll();
    assert.equal(requests.at(-1)[0], '/api/remote-view/status?verificationId=view');
    assert.equal(component.remoteVerificationOpen, false);
    assert.equal(component.overlayProgress.publisherVerification, null);
    assert.equal(component.articleContentCache.has(url), false);
    assert.equal(retries[0].article.isCached, false);
    assert.equal(retries[0].options.bypassCache, true);
    notices.applyProgress(component, { verificationCleared: true }, 'failed-article');
    await poll();
    assert.equal(retries.length, 1);
});

for (const stopBy of ['inactive status', 'close', 'three-minute cap']) {
    test(`remote verification stops status polling after ${stopBy}`, async () => {
        let tick;
        let expire;
        let pollCalls = 0;
        let intervalClears = 0;
        let timeoutClears = 0;
        let finishPoll;
        let pollSignal;
        const browser = vm.createContext({
            window: {}, URLSearchParams, AbortController,
            setInterval(run, delay) { assert.equal(delay, 2000); tick = run; return 1; },
            clearInterval(id) { assert.equal(id, 1); intervalClears++; },
            setTimeout(run, delay) { assert.equal(delay, 180_000); expire = run; return 2; },
            clearTimeout(id) { assert.equal(id, 2); timeoutClears++; },
            async fetch(endpoint, { signal }) {
                if (endpoint.endsWith('/close')) return { ok: true, json: async () => ({ verificationCleared: false }) };
                pollCalls++;
                pollSignal = signal;
                if (stopBy !== 'inactive status') await new Promise(resolve => { finishPoll = resolve; });
                return { ok: true, json: async () => ({ session: { active: false } }) };
            }
        });
        vm.runInContext(readFileSync(new URL('../public/js/article/verification-notice.js', import.meta.url), 'utf8'), browser);
        const notices = browser.window.ReaderPublisherVerification;
        const component = { overlayProgressInterval: 1, remoteVerificationOpen: true };
        const connection = new AbortController();
        const request = { connection, verificationId: 'active-session' };
        notices.remoteRequests.set(component, request);
        notices.pollRemoteStatus(component, request, connection);
        const result = tick();
        if (stopBy === 'close') notices.closeRemote(component);
        if (stopBy === 'three-minute cap') expire();
        finishPoll?.();
        await result;
        await tick();
        assert.equal(pollCalls, 1);
        assert.equal(pollSignal.aborted, true);
        assert.equal(intervalClears, 1);
        assert.equal(timeoutClears, 1);
        assert.equal(request.stopStatusPoll, null);
    });
}

test('feature composition preserves lazy getters, proxy this, and per-instance state', () => {
    const context = vm.createContext({});
    vm.runInContext(readFileSync(new URL('../public/js/app/component.js', import.meta.url), 'utf8'), context);
    const result = vm.runInContext(`(() => {
        let getterCalls = 0;
        const factories = [
            () => ({ get total() { getterCalls++; return this.count + this.offset; }, increment() { this.count++; } }),
            () => ({ count: 1, offset: 2, pending: new Set() })
        ];
        const app = ReaderComponent.compose(factories);
        const untouched = getterCalls;
        const proxy = new Proxy(app, { get(target, key, receiver) { return key === 'offset' ? 10 : Reflect.get(target, key, receiver); } });
        proxy.increment();
        const total = proxy.total;
        app.pending.add('first-instance');
        return { untouched, total, count: app.count, isolated: ReaderComponent.compose(factories).pending.size === 0,
            isGetter: typeof Object.getOwnPropertyDescriptor(app, 'total').get === 'function' };
    })()`, context);
    assert.deepEqual(JSON.parse(JSON.stringify(result)), { untouched: 0, total: 12, count: 2, isolated: true, isGetter: true });
});

test('reader partials preserve literal content and reject missing or circular includes', () => {
    assert.equal(composeReaderPartials('before<!-- reader:include outer -->\nafter', {
        outer: '<section><!-- reader:include inner -->\n</section>', inner: '$& $1 <div x-data="{ open: true }"></div>'
    }), 'before<section>$& $1 <div x-data="{ open: true }"></div></section>after');
    assert.throws(() => composeReaderPartials('<!-- reader:include missing -->', {}), /Missing reader partial/);
    assert.throws(() => composeReaderPartials('<!-- reader:include a -->', { a: '<!-- reader:include b -->', b: '<!-- reader:include a -->' }), /Circular reader partial/);
});

test('composed production shell retains synchronous Alpine startup and a single card template', async () => {
    const renderer = createReaderAssetRenderer();
    const html = await renderer.html();
    assert.doesNotMatch(html, /<!-- reader:(?:include|article-card-component)/);
    assert.equal((html.match(/x-data="rssApp\(\)"/g) || []).length, 1);
    assert.equal((html.match(/<template x-for="\(article, articleIndex\) in displayedArticles"/g) || []).length, 1);
    assert.match(html, /<script src="\/script\.js\?v=[^"]+"><\/script>/);
    assert.match(html, /x-show="!isLoggedIn"[^>]*class="[^"]*fixed inset-0[^"\n]*z-\[1000\]/);
    assert.ok(html.indexOf('/api/data?') < html.indexOf('alpinejs/collapse'));
    assert.ok(html.indexOf('dataset.imageFocus') < html.indexOf('src="/public/image-focus.js'));
    new vm.Script(await renderer.script());
    for (const filename of READER_ASSET_PATHS.clientModules) new vm.Script(readFileSync(filename, 'utf8'), { filename });
});

test('head prefetch preserves authentication, saved-state guards and Smart route parameters', () => {
    const html = readFileSync(READER_ASSET_PATHS.index, 'utf8');
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]);
    assert.equal(scripts.length, 2, 'only the two timing-critical bootstraps remain inline');
    const run = ({ auth = true, saved = false, hash = '', width = 390, disabledStorage = false } = {}) => {
        const requests = [];
        const storage = { getItem(key) { if (disabledStorage) throw new Error('Storage disabled'); return key === 'rssAppState' && saved ? '{}' : null; } };
        vm.runInNewContext(scripts[1], {
            document: { cookie: auth ? 'auth=true' : '' }, window: { innerWidth: width }, location: { hash },
            localStorage: storage, sessionStorage: storage, URLSearchParams,
            fetch: (url, options) => { requests.push({ url, credentials: options.credentials }); return Promise.resolve({ ok: true }); }
        });
        return requests;
    };
    const request = run()[0];
    assert.equal(request.credentials, 'same-origin');
    assert.equal(new URL(request.url, 'http://fixture').searchParams.get('limit'), '15');
    assert.equal(new URL(request.url, 'http://fixture').searchParams.get('filterValue'), 'news_vietnam');
    const global = new URL(run({ hash: '#smart/tech_world?article=encoded', width: 1440 })[0].url, 'http://fixture').searchParams;
    assert.equal(global.get('filterValue'), 'tech_global');
    assert.equal(global.get('smartRegion'), 'global');
    assert.equal(global.get('smartMode'), null, 'Top mode is never requested');
    assert.equal(global.get('limit'), '40');
    for (const options of [{ auth: false }, { saved: true }, { hash: '#category/Forum' }, { disabledStorage: true }]) assert.deepEqual(run(options), []);
});

test('head prefetch discards an unauthorized response and clears the stale hint', async () => {
    const html = readFileSync(READER_ASSET_PATHS.index, 'utf8');
    const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)][1][1];
    const document = { cookie: 'auth=true' };
    const window = { innerWidth: 390 };
    const storage = { getItem: () => null };
    vm.runInNewContext(script, {
        document, window, location: { hash: '' }, localStorage: storage, sessionStorage: storage, URLSearchParams,
        fetch: async () => new Response('Unauthorized', { status: 401 })
    });
    assert.equal(await window.__rssInitialDataRequest.promise, null);
    assert.equal(window.__rssInitialDataRequest.sessionRequired, true);
    assert.match(document.cookie, /^auth=; Max-Age=0; Path=\//);
});

function authBootstrap(fetch, initialRequest) {
    const window = { location: new URL('https://reader.example/'), addEventListener() {}, __rssInitialDataRequest: initialRequest };
    const document = { cookie: 'auth=true', addEventListener() {} };
    const storage = { getItem: () => null };
    const context = vm.createContext({ window, document, fetch, URL, setInterval() {}, setTimeout() {}, alert() {},
        localStorage: storage, sessionStorage: storage });
    vm.runInContext(readFileSync(new URL('../public/js/app/bootstrap.js', import.meta.url), 'utf8'), context);
    const app = vm.runInContext('ReaderAppBootstrap.create()', context);
    const noop = () => {};
    Object.assign(app, { $watch: noop, installTooltipDismissListeners: noop, loadCacheState: noop, fetchSmartSettings: noop,
        fetchContentFilterSettings: noop, fetchSmartSources: noop, fetchUniversalUserStateSnapshot: noop, fetchData: noop,
        startServerEvents: noop, stopServerEvents: noop, fetchSyncStatus: noop, getFilterFromHash: noop,
        fetchGeminiDebugStats: noop, closeArticleOverlay: noop, categories: [], userPreferences: {} });
    return { app, document, context, window };
}

function installEventStream(app, context) {
    const timers = new Map();
    let nextTimer = 0;
    context.setTimeout = (callback, delay) => {
        assert.equal(delay, 250);
        timers.set(++nextTimer, callback);
        return nextTimer;
    };
    context.clearTimeout = timer => timers.delete(timer);
    context.EventSource = class {
        constructor(url) { assert.equal(url, '/api/events'); }
        addEventListener() {}
        close() { this.closed = true; }
    };
    vm.runInContext(readFileSync(new URL('../public/js/app/server-events.js', import.meta.url), 'utf8'), context);
    Object.assign(app, vm.runInContext('ReaderAppServerEvents.create()', context));
    app.startServerEvents();
    return { timers, runTimer() {
        assert.equal(timers.size, 1);
        const [id, callback] = timers.entries().next().value;
        timers.delete(id);
        return callback();
    } };
}

test('an unauthenticated session shows login and never restores the private app from a legacy hint', async () => {
    const { app, document, window } = authBootstrap(async url => {
        assert.equal(url, '/api/session');
        return Response.json({ authenticated: false, legacy: false });
    });
    app.fetchData = () => assert.fail('Loaded protected app data');
    await app.initApp();
    assert.equal(app.isLoggedIn, false);
    assert.equal(app.authLegacy, false);
    assert.equal(window.__rssInitialDataRequest, null);
    assert.match(document.cookie, /^auth=; Max-Age=0; Path=\//);
});

test('an old matching snapshot reloads cards and retains pending user actions', async () => {
    const { app, context, window } = authBootstrap(async () => Response.json({ authenticated: true }));
    vm.runInContext(readFileSync(new URL('../public/js/vietnamese-text.cjs', import.meta.url), 'utf8'), context);
    const saved = {
        articles: [{ link: 'https://article.test/old' }], savedStates: [], readStates: [],
        keywordMatchingVersion: 0, currentPage: 3, pendingReadLinks: ['https://article.test/pending']
    };
    context.sessionStorage.getItem = () => JSON.stringify(saved);
    window.history = { replaceState() {} };
    let fetched = 0;
    Object.assign(app, {
        articles: [],
        dedupeStateLinks: values => values || [],
        normalizeStateLink: value => value,
        applyPendingStateMutations: (_, values) => values,
        fetchData() {
            fetched++;
            assert.equal(this.articles.length, 0);
            assert.equal(this.readStates.has(saved.pendingReadLinks[0]), true);
        }
    });
    await app.initApp();
    assert.equal(fetched, 1);
    assert.equal(app.currentPage, undefined);
});

test('Board rule editing rejects an alternate Vietnamese spelling without rewriting a legacy rule', () => {
    const context = vm.createContext({});
    for (const name of ['vietnamese-text.cjs', 'board/cache.js']) {
        vm.runInContext(readFileSync(new URL('../public/js/' + name, import.meta.url), 'utf8'), context);
    }
    const app = vm.runInContext('ReaderBoardCache.create()', context);
    const rule = { keywords: ['cừơi'] };
    app.addCacheKeyword(rule, { value: 'CƯỜI' });
    app.editCacheKeyword(rule, 0, { value: 'cười' });
    app.addCacheKeyword(rule, { value: 'cươi' });
    assert.deepEqual([...rule.keywords], ['cừơi', 'cươi']);
});

test('a late unauthorized head prefetch sends the reader back to login', async () => {
    const pending = Promise.withResolvers();
    const early = { promise: pending.promise };
    const { app, document } = authBootstrap(async () => Response.json({ authenticated: true }), early);
    await app.initApp();
    assert.equal(app.isLoggedIn, true);
    early.sessionRequired = true;
    pending.resolve(null);
    await pending.promise;
    assert.equal(app.isLoggedIn, false);
    assert.match(document.cookie, /^auth=; Max-Age=0; Path=\//);
});

test('session guard returns the original response and sends only same-origin session failures to login', async () => {
    for (const unauthorized of ['Unauthorized', JSON.stringify({ code: 'SESSION_REQUIRED' })]) {
        const { app, context, document } = authBootstrap(async url => url === '/api/session'
            ? Response.json({ authenticated: true }) : new Response(unauthorized, { status: 401 }));
        await app.initApp();
        assert.equal(app.isLoggedIn, true);
        await context.fetch('/api/login');
        await context.fetch('https://external.example/api/data');
        assert.equal(app.isLoggedIn, true);
        const response = await context.fetch(new Request('https://reader.example/api/data'));
        assert.equal(await response.text(), unauthorized);
        assert.equal(app.isLoggedIn, false);
        assert.match(document.cookie, /^auth=; Max-Age=0; Path=\//);
    }
});

test('sign out everywhere uses the dedicated endpoint and an old 401 cannot sign out a fresh login', async () => {
    const pending = Promise.withResolvers();
    const requests = [];
    const { app, context } = authBootstrap(async url => {
        requests.push(url);
        if (url === '/api/session') return Response.json({ authenticated: true });
        if (url === '/api/data') return pending.promise;
        return new Response('OK');
    });
    await app.initApp();
    const stale = context.fetch('/api/data');
    await app.logout(true);
    assert.equal(app.isLoggedIn, false);
    await app.login();
    pending.resolve(new Response('Unauthorized', { status: 401 }));
    await stale;
    assert.equal(app.isLoggedIn, true);
    assert.deepEqual(requests, ['/api/session', '/api/data', '/api/logout-everywhere', '/api/login']);
});

test('EventSource errors coalesce into a session check and show login when the session is gone', async () => {
    let checks = 0;
    const pending = Promise.withResolvers();
    const { app, context, document } = authBootstrap(async url => {
        assert.equal(url, '/api/session');
        return ++checks === 1 ? Response.json({ authenticated: true }) : pending.promise;
    });
    await app.initApp();
    const { timers, runTimer } = installEventStream(app, context);
    const source = app.serverEvents;
    source.onopen();
    source.onerror();
    source.onerror();
    assert.equal(app.serverEventsConnected, false);
    assert.equal(checks, 1);
    const check = runTimer();
    source.onerror();
    assert.equal(checks, 2);
    assert.equal(timers.size, 0);
    pending.resolve(Response.json({ authenticated: false }));
    await check;
    assert.equal(app.isLoggedIn, false);
    assert.equal(source.closed, true);
    assert.equal(app.serverEvents, null);
    assert.match(document.cookie, /^auth=; Max-Age=0; Path=\//);
    source.onerror();
    assert.equal(timers.size, 0);
});

test('EventSource reconnects after a temporary failure and ignores checks from a replaced stream', async () => {
    const pending = Promise.withResolvers();
    let checks = 0;
    const { app, context } = authBootstrap(async url => {
        assert.equal(url, '/api/session');
        if (++checks === 1) return Response.json({ authenticated: true });
        if (checks === 2) throw new Error('offline');
        return pending.promise;
    });
    await app.initApp();
    const { timers, runTimer } = installEventStream(app, context);
    const source = app.serverEvents;
    source.onerror();
    source.onopen();
    assert.equal(timers.size, 0);
    source.onerror();
    await runTimer();
    assert.equal(app.isLoggedIn, true);
    assert.equal(app.serverEvents, source);
    assert.equal(timers.size, 0);
    source.onerror();
    const check = runTimer();
    app.stopServerEvents();
    app.startServerEvents();
    assert.notEqual(app.serverEvents, source);
    pending.resolve(Response.json({ authenticated: false }));
    await check;
    assert.equal(app.isLoggedIn, true);
    assert.equal(checks, 3);
});

test('disabled login shows the server configuration error in the login panel', async () => {
    const { app, context } = authBootstrap(async url => {
        assert.equal(url, '/api/login');
        return Response.json({ code: 'LOGIN_DISABLED' }, { status: 503 });
    });
    context.alert = () => assert.fail('Login used the incorrect-password alert');
    await app.login();
    assert.equal(app.isLoggedIn, false);
    assert.equal(app.loginError, 'Sign-in is disabled: server has no admin password configured');
    const template = readFileSync(new URL('../public/components/login.html', import.meta.url), 'utf8');
    assert.match(template, /x-show="loginError" x-text="loginError" role="alert"/);
});

test('Not interested popup is composed from keyword modules only; the old rule picker is gone', async () => {
    const modules = READER_ASSET_PATHS.clientModules.map(filename => String(filename));
    assert.ok(modules.some(filename => filename.endsWith('smart/feedback-picker.js')));
    assert.ok(!modules.some(filename => /feedback-semantics/.test(filename)));
    const html = await createReaderAssetRenderer().html();
    assert.ok(html.includes('Hide stories like this'));
    assert.ok(html.includes('Hide matching stories') || html.includes('feedbackConfirmLabel'));
    assert.ok(html.includes('/api/content-filters/suggest') === false, 'the route is requested by the client module, not inlined in markup');
    assert.ok(!html.includes('Smart Articles'));
    assert.ok(!html.includes('None of these'));
    assert.ok(!html.includes('Review meaning'));
    const script = await createReaderAssetRenderer().script();
    assert.ok(script.includes('/api/content-filters/suggest'));
    assert.ok(!script.includes('/api/smart-feedback/suggestions') && !script.includes('/api/smart-feedback/apply'));
    assert.ok(!script.includes('smartPersonalFilters') && !script.includes('SmartFeedbackSemantics'));
});
