import test from 'node:test';
import assert from 'node:assert/strict';
import { registerArticleRoutes } from '../src/routes/article-routes.js';
import { createArticleProgress } from '../src/articles/progress.js';
import { publisherVerificationError } from '../src/articles/publisher-verification.js';
import { runArticleFetchTask } from '../src/articles/fetch-lanes.js';
import { sourceCooldown } from '../src/articles/source-cooldown.js';
import { getRemoteVerificationTarget } from '../src/remote-view/verification-sessions.js';

const base = 'https://voz.vn/t/example.123456';
const page = base + '/page-3';
const queryPage = base + '/?page=3';
const savedPage = {
    url: queryPage,
    title: 'Saved thread',
    content: '<article class="voz-post" data-absolute-post-id="123">Saved post</article>'
        + '<article class="voz-post" data-absolute-post-id="124">Saved reply</article>',
    pagination: { currentPage: 3, nextUrl: base + '/page-4' },
    fetchStrategy: 'cloudflare'
};

function fixture({ methods = ['opencli-fetch'], ...overrides } = {}) {
    const progress = createArticleProgress();
    let route;
    registerArticleRoutes({
        app: {
            get(path, ...handlers) {
                if (path === '/api/article-content') route = handlers.slice(1);
            },
            post() {}
        },
        ...progress,
        progress,
        isProtectedDeletedSourceSnapshot: async () => false,
        getCachedArticle: async () => null,
        getLastKnownCachedArticle: async () => null,
        getArticleFetchPolicy: async () => ({
            availableStrategies: methods, allAvailableStrategies: methods,
            strategyOrder: methods, configuredMethods: methods, hasStrictConfiguredMethods: true
        }),
        getArticleFetchPreferences: async () => ({}),
        deletedVozThreads: new Set(),
        cacheArticleResult: async () => {},
        expandArticleResultForSource: async (_url, result) => result,
        recordArticleFetchOutcome: async () => {},
        requiresIndependentDeletionConfirmation: () => false,
        triggerNextFiveArticlesPrefetch: async () => [],
        ...overrides
    });
    return {
        progress,
        async open(query = {}) {
            const req = { query: { url: page, threadPage: '1', ...query } };
            const res = {
                statusCode: 200,
                status(code) { this.statusCode = code; return this; },
                json(body) { this.body = body; }
            };
            let handled;
            const run = index => {
                if (index === route.length - 1) handled = route[index](req, res);
                else route[index](req, res, () => run(index + 1));
            };
            run(0);
            await handled;
            return res.body;
        }
    };
}

test('normal VOZ opens serve an underfilled or last-known saved page before any live work', { timeout: 5000 }, async t => {
    const inspect = t.mock.method(sourceCooldown, 'inspect', async () => assert.fail('cache hit entered cooldown'));
    for (const [dependency, url] of [['getCachedArticle', queryPage], ['getLastKnownCachedArticle', page]]) {
        let backgroundStarted = false, liveCalls = 0;
        const { open } = fixture({
            [dependency]: async key => key === queryPage ? savedPage : null,
            fetchArticleHtmlByStrategy: async () => { liveCalls++; return new Promise(() => {}); },
            triggerVozCurrentPageBackgroundUpdate: () => {
                backgroundStarted = true;
                return new Promise(() => {});
            }
        });
        const result = await open({ url });
        assert.equal(result.cached, true, result.error);
        assert.match(result.content, /Saved post/);
        assert.equal(result.pagination.currentPage, 3);
        assert.deepEqual(result.configuredFetchMethods, ['opencli-fetch']);
        assert.equal(liveCalls, 0);
        assert.equal(backgroundStarted, true);
    }
    assert.equal(inspect.mock.callCount(), 0);
});

test('normal opens skip a mismatched saved page and use live fetching when no usable copy exists', async () => {
    let liveCalls = 0;
    const { open } = fixture({
        getLastKnownCachedArticle: async () => ({ ...savedPage, pagination: { currentPage: 1 } }),
        fetchArticleHtmlByStrategy: async () => { liveCalls++; throw new Error('Publisher offline'); }
    });
    const result = await open();
    assert.match(result.error, /Failed to fetch article/);
    assert.equal(liveCalls, 1);
    assert.equal(result.publisherVerification, undefined);
});

test('each explicit bypass or frontier flag attempts live and includes actionable verification on fallback', async () => {
    let liveCalls = 0, cacheReads = 0;
    const { open, progress } = fixture({
        getCachedArticle: async () => { cacheReads++; return savedPage; },
        getLastKnownCachedArticle: async key => key === queryPage ? savedPage : null,
        fetchArticleHtmlByStrategy: async () => { liveCalls++; throw publisherVerificationError({ status: 403 }); }
    });
    for (const flag of ['bypassCache', 'bypassBoardCache', 'frontier']) {
        const result = await open({ [flag]: '1', requestId: flag });
        assert.equal(result.liveRefreshFailed, true);
        assert.match(result.content, /Saved post/);
        assert.equal(result.publisherVerification.url, page);
        assert.equal(result.publisherVerification.remoteEligible, true);
        const state = progress.articleFetchProgress.get(flag);
        assert.equal(state.failed, true);
        assert.deepEqual(state.publisherVerification, result.publisherVerification);
        assert.equal((await getRemoteVerificationTarget(state, page, { cooldown: sourceCooldown })).url, page);
    }
    assert.equal(liveCalls, 3);
    assert.equal(cacheReads, 0);
});

test('frontier failure without saved fallback carries verification even for direct-only sources', async () => {
    const url = 'https://www.voz.vn/t/example.123456/page-4';
    const { open } = fixture({
        methods: ['direct'],
        fetchArticleHtmlByStrategy: async () => { throw publisherVerificationError({ status: 403 }); }
    });
    const result = await open({ url, frontier: '1', requestId: 'direct-only' });
    assert.match(result.error, /Failed to fetch article/);
    assert.equal(result.publisherVerification.url, url);
    assert.equal(result.publisherVerification.remoteEligible, false);
});

test('a challenged method or a skipped cooldown stays silent when the next VOZ method succeeds', async () => {
    const rejectedAttempts = [
        () => runArticleFetchTask(page, () => { throw publisherVerificationError({ status: 403 }); }),
        () => { throw Object.assign(new Error('Publisher cooldown'), {
            code: 'SOURCE_COOLDOWN', source: 'voz.vn', retryAt: Date.now() + 60_000
        }); }
    ];
    for (const rejectFirst of rejectedAttempts) {
        const { open, progress } = fixture({
            methods: ['direct', 'opencli-fetch'],
            fetchArticleHtmlByStrategy: (strategy, url) => strategy === 'direct'
                ? rejectFirst()
                : runArticleFetchTask(url, () => '<article class="voz-post">' + 'Fresh VOZ post. '.repeat(60) + '</article>'),
            parseArticleHtmlContent: async (content, url, fetchStrategy) => ({
                url, title: 'Fresh thread', content, fetchStrategy, pagination: { currentPage: 3 }
            })
        });
        const states = [];
        progress.onArticleProgress((id, state) => { if (id === 'fresh') states.push(state); });
        const result = await open({ frontier: '1', requestId: 'fresh' });
        assert.equal(result.fetchStrategy, 'opencli-fetch', result.error);
        assert.equal(result.liveRefreshFailed, undefined);
        assert.equal(Object.hasOwn(result, 'publisherVerification'), false);
        assert.equal(states.at(-1)?.done, true);
        assert.ok(states.every(state => !Object.hasOwn(state, 'publisherVerification')));
    }
});

test('VOZ verification reaches progress and the response only after all methods fail', async () => {
    const attempted = [];
    const { open, progress } = fixture({
        methods: ['direct', 'opencli-fetch'],
        fetchArticleHtmlByStrategy: (strategy, url) => runArticleFetchTask(url, () => {
            attempted.push(strategy);
            throw publisherVerificationError({ status: 403 });
        })
    });
    const publications = [];
    progress.onArticleProgress((id, state) => {
        if (id === 'blocked' && state.publisherVerification) {
            publications.push({ attempted: [...attempted], done: state.done });
        }
    });
    const result = await open({ frontier: '1', requestId: 'blocked' });
    assert.match(result.error, /Failed to fetch article/);
    assert.equal(result.publisherVerification.url, page);
    assert.equal(result.publisherVerification.remoteEligible, true);
    const state = progress.articleFetchProgress.get('blocked');
    assert.deepEqual(state.publisherVerification, result.publisherVerification);
    assert.equal(state.failed, true);
    assert.deepEqual(publications, [{ attempted: ['direct', 'opencli-fetch'], done: true }]);
});

test('a cooldown that blocks the entire VOZ request surfaces in the final failure', async () => {
    const retryAt = Date.now() + 60_000;
    const { open, progress } = fixture({
        getArticleFetchPolicy: async () => {
            throw Object.assign(new Error('Publisher cooldown'), { code: 'SOURCE_COOLDOWN', source: 'voz.vn', retryAt });
        }
    });
    const result = await open({ frontier: '1', requestId: 'paused' });
    assert.equal(result.error, 'Publisher cooldown');
    assert.equal(result.publisherVerification.retryAt, retryAt);
    const state = progress.articleFetchProgress.get('paused');
    assert.equal(state.done, true);
    assert.equal(state.failed, true);
    assert.deepEqual(state.publisherVerification, result.publisherVerification);
});
