import { readReaderClientSource } from './helpers/reader-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { waitForResponse } from '../src/ai/gemini-web.js';
import { runGlobalAiTask, setGlobalAiReadingMode } from '../src/ai/global-ai-scheduler.js';
import { registerContentFilterRoutes } from '../src/routes/content-filter-routes.js';

const script = readReaderClientSource();
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const response = keywords => ({ ok: true, json: async () => ({ keywords }) });
function reader(t) {
    const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://reader.test', runScripts: 'outside-only', pretendToBeVisual: true });
    dom.window.fetch = async () => response([]);
    dom.window.eval(script);
    t.after(() => dom.window.close());
    const app = dom.window.rssApp();
    app.fetchData = async () => {};
    return { app, window: dom.window };
}

test('first filter modal opening hydrates from the startup request without reopening', async t => {
    const { app, window } = reader(t);
    const gate = deferred(); let requests = 0;
    window.fetch = () => { requests++; return gate.promise; };
    const startup = app.fetchContentFilterSettings();
    app.openContentFilterSettings();
    assert.equal(app.contentFilterLoading, true);
    gate.resolve(response(['saved keyword']));
    await startup;
    assert.equal(requests, 1);
    assert.deepEqual([...app.blockedKeywordsDraft], ['saved keyword']);
    assert.equal(app.contentFilterSettingsOpen, true);
});

test('filter save filters the current list before acknowledgement, rejects duplicate saves, and survives reload', async t => {
    const { app, window } = reader(t);
    const gate = deferred(); let writes = 0; let stored = ['old'];
    app.contentFilterLoaded = true;
    app.blockedKeywords = ['old'];
    app.openContentFilterSettings();
    app.blockedKeywordsDraft = ['new'];
    window.fetch = async (url, options) => {
        assert.equal(url, '/api/content-filter-settings/changes/v1');
        writes++;
        await gate.promise;
        const { add, remove } = JSON.parse(options.body);
        stored = [...stored.filter(keyword => !remove.includes(keyword)), ...add];
        return { ok: true, json: async () => ({ ok: true, version: 1, keywords: stored, added: add }) };
    };
    app.articles = [{ link: 'https://reader.test/new', title: 'new' }, { link: 'https://reader.test/old', title: 'old' }];
    app.fetchData = () => assert.fail('filter changes must not reload the feed');
    const saving = app.saveContentFilterSettings();
    await app.saveContentFilterSettings();
    assert.deepEqual(Array.from(app.displayedArticles, article => article.title), ['old']);
    assert.equal(writes, 1);
    assert.equal(app.savingContentFilter, true);
    assert.equal(app.contentFilterSettingsOpen, true);
    assert.deepEqual([...app.blockedKeywords], ['old']);
    gate.resolve(); await saving;
    assert.equal(app.contentFilterSettingsOpen, false);
    const reloaded = reader(t);
    reloaded.window.fetch = async () => response(stored);
    reloaded.app.openContentFilterSettings();
    await reloaded.app.contentFilterLoadPromise;
    assert.deepEqual([...reloaded.app.blockedKeywordsDraft], ['new']);
});

test('failed filter save retains the draft and reports failure', async t => {
    const { app, window } = reader(t);
    app.contentFilterLoaded = true;
    app.blockedKeywords = ['old'];
    app.openContentFilterSettings();
    app.blockedKeywordsDraft = ['new'];
    window.fetch = async () => ({ ok: false });
    await app.saveContentFilterSettings();
    assert.deepEqual([...app.blockedKeywords], ['old']);
    assert.deepEqual([...app.blockedKeywordsDraft], ['new']);
    assert.equal(app.contentFilterSettingsOpen, true);
    assert.match(app.contentFilterError, /Could not save/);
});

test('filter route acknowledges only after durable storage and permits explicitly removing the final keyword', async () => {
    const routes = new Map(); const gate = deferred(); let stored; let acknowledged = false;
    registerContentFilterRoutes({ app: { get() {}, post: (url, ...handlers) => routes.set(url, handlers.at(-1)) },
        env: { RSS_DATA: { updateMany: async (keys, update, options) => {
            assert.deepEqual(keys, ['blockedArticleKeywords', 'blockedKeywordToneAliases']);
            assert.equal(options.allowLargeReduction, true);
            await gate.promise;
            stored = JSON.parse(update({ blockedArticleKeywords: ['old'] }).blockedArticleKeywords);
        } } } });
    const saving = routes.get('/api/content-filter-settings/changes/v1')({ body: { remove: ['old'] } }, { json: () => { acknowledged = true; } });
    assert.equal(acknowledged, false);
    gate.resolve(); await saving;
    assert.deepEqual(stored, []);
    assert.equal(acknowledged, true);
});

test('the new reader rolls back against a legacy or unknown keyword endpoint without a replacement write', async t => {
    const { app, window } = reader(t);
    const stored = Array.from({ length: 42 }, (_, i) => `keyword ${i}`);
    app.applyFeedbackKeywordList(stored);
    const requests = [];
    const legacyHandler = (_url, request) => JSON.parse(request.body).keywords || [];
    let oldDatabase = stored;
    window.fetch = async (url, request) => {
        requests.push(url);
        if (url === '/api/content-filter-settings') oldDatabase = legacyHandler(url, request);
        return { ok: false, status: 404 };
    };
    await assert.rejects(app.changeContentFilterKeywords({ add: ['new'] }), /server is still updating/);
    assert.deepEqual(requests, ['/api/content-filter-settings/changes/v1']);
    assert.equal(oldDatabase, stored);
    assert.deepEqual([...app.blockedKeywords], stored);
    assert.equal(app.blockedKeywordMutations.length, 0);
    window.fetch = async () => ({ ok: true, json: async () => ({ ok: true, version: 99, keywords: [], added: [] }) });
    await assert.rejects(app.changeContentFilterKeywords({ remove: [stored[0]] }), /Could not save/);
    assert.deepEqual([...app.blockedKeywords], stored);
});

test('a Settings draft without a pending keyword saves only its own edits', async t => {
    const { app, window } = reader(t);
    const gate = deferred();
    const posts = [];
    let cardReads = 0;
    let stored = ['old'];
    app.contentFilterLoaded = true;
    app.applyFeedbackKeywordList(stored);
    window.fetch = async (url, options) => {
        if (url.startsWith('/api/data?')) {
            cardReads++;
            return { ok: true, json: async () => ({ articles: [{ link: 'https://reader.test/restored', title: 'old' }] }) };
        }
        assert.equal(url, '/api/content-filter-settings/changes/v1');
        const { add, remove } = JSON.parse(options.body);
        posts.push({ add, remove });
        if (posts.length === 1) await gate.promise;
        stored = [...stored.filter(keyword => !remove.includes(keyword)), ...add];
        return { ok: true, json: async () => ({ ok: true, version: 1, keywords: stored, added: add }) };
    };
    const pending = app.applySmartFeedbackKeywords(['from story']);
    app.openContentFilterSettings();
    assert.deepEqual([...app.blockedKeywordsDraft], ['old']);
    app.blockedKeywordsDraft = ['from settings'];
    const saving = app.saveContentFilterSettings();
    assert.deepEqual([...app.effectiveBlockedKeywordTokens()], ['from story', 'from settings']);
    assert.equal(posts.length, 1);
    const later = deferred();
    const save = window.fetch;
    window.fetch = async (url, options) => {
        if (options?.body && JSON.parse(options.body).add.includes('another story')) await later.promise;
        return save(url, options);
    };
    const last = app.applySmartFeedbackKeywords(['another story']);
    gate.resolve();
    await pending;
    await saving;
    assert.deepEqual(posts, [{ add: ['from story'], remove: [] }, { add: ['from settings'], remove: ['old'] }]);
    assert.equal(cardReads, 0);
    later.resolve();
    await last;
    assert.deepEqual(stored, ['from story', 'from settings', 'another story']);
    assert.equal(cardReads, 1);
    assert.equal(app.contentFilterSettingsOpen, false);
    app.dismissFeedbackToast();
});

test('a new reader preserves both saved spellings against a server with exact v1 matching', async t => {
    const { app, window } = reader(t);
    let stored = ['toà án', 'tòa án', 'giá vàng'];
    const writes = [];
    window.fetch = async (url, options) => {
        assert.equal(url, '/api/content-filter-settings/changes/v1');
        const { add, remove } = JSON.parse(options.body);
        writes.push({ add, remove });
        stored = [...stored.filter(keyword => !remove.includes(keyword)), ...add];
        return { ok: true, json: async () => ({ ok: true, version: 1, keywords: stored, added: add }) };
    };
    app.applyFeedbackKeywordList(stored);
    app.contentFilterLoaded = true;
    app.openContentFilterSettings();
    assert.deepEqual([...app.blockedKeywordsDraft], ['tòa án', 'giá vàng']);
    app.editContentFilterKeyword(0, { value: 'toà án' });
    app.addContentFilterKeyword({ value: 'cừơi' });
    await app.saveContentFilterSettings();
    assert.deepEqual(writes, [{ add: ['cừơi'], remove: [] }]);
    assert.deepEqual(stored, ['toà án', 'tòa án', 'giá vàng', 'cừơi']);

    app.openContentFilterSettings();
    app.removeContentFilterKeyword(0);
    await app.saveContentFilterSettings();
    assert.deepEqual(writes[1], { add: [], remove: ['toà án', 'tòa án'] });
    assert.deepEqual(stored, ['giá vàng', 'cừơi']);
});

test('duplicate keyword acknowledgements let the open tab restore server-filtered cards without a full reload', async t => {
    const { app, window } = reader(t);
    const kept = { link: 'https://reader.test/kept', title: 'Kept article' };
    const restored = { link: 'https://reader.test/restored', title: 'Old filtered article' };
    const cards = deferred();
    const requests = [];
    app.selectedFilterType = 'today';
    app.articles = [kept];
    app.contentFilterLoaded = true;
    app.applyFeedbackKeywordList(['old'], 4);
    app.fetchData = () => assert.fail('keyword changes must leave the current list request alone');
    window.fetch = async path => {
        requests.push(new URL(path, window.location.origin));
        return cards.promise;
    };
    app.applyFeedbackKeywordList([], 5); // Server event.
    app.applyFeedbackKeywordList([], 5); // The initiating request's acknowledgement.
    cards.resolve({ ok: true, json: async () => ({ articles: [{ ...kept }, restored], hasMore: true }) });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].pathname, '/api/data');
    assert.equal(requests[0].searchParams.get('cardsOnly'), '1');
    assert.equal(app.articles[0], kept);
    assert.equal(app.articles[1], restored);
});

test('Gemini accepts complete JSON with completion controls on the first poll', async () => {
    let calls = 0;
    const page = { evaluate: async () => { calls++; return { text: '{"sections":[]}', responseFinished: true, generating: false }; } };
    assert.equal(await waitForResponse(page, '', 1000, true), '{"sections":[]}');
    assert.equal(calls, 1);
});

test('Gemini never accepts a partial root when generation controls disappear', async () => {
    let calls = 0;
    const page = { evaluate: async () => ({ text: ++calls < 4 ? '{"sections":[{"text":"partial"}' : '{"sections":[]}', responseFinished: calls >= 4, generating: false }) };
    assert.equal(await waitForResponse(page, '', 5000, true), '{"sections":[]}');
    assert.equal(calls, 4);
});

test('Gemini accepts complete JSON when completion controls are absent', async () => {
    let calls = 0;
    const page = { evaluate: async () => { calls++; return { text: '{"sections":[]}', responseFinished: false, generating: false }; } };
    assert.equal(await waitForResponse(page, '', 5000, true), '{"sections":[]}');
    assert.equal(calls, 1);
});

test('a slow Web attempt cannot consume the API fallback timeout', async () => {
    const source = readFileSync(new URL('../summary-engine.js', import.meta.url), 'utf8');
    const start = source.indexOf('async function generateWithFallback(');
    const fn = source.slice(start, source.indexOf('\n}', start) + 2);
    let now = 0; let apiTimeout; let webTimeout;
    const generate = vm.runInNewContext(`(${fn})`, {
        Date: { now: () => now }, console,
        globalAiTaskActive: () => true,
        generateWithAntigravity: async () => { now += 25000; throw Error('Unavailable'); },
        getGeminiWebCooldownState: () => ({}),
        generateWithGeminiWeb: async (_prompt, options) => { webTimeout = options.timeoutMs; now += 150000; throw Error('Web setup/response failed'); },
        geminiGenerateWithDiscovery: async (_model, _prompt, options) => { apiTimeout = options.timeoutMs; return { text: 'done' }; }
    });
    assert.equal((await generate('fixture-model', 'prompt', { timeoutMs: 120000 })).text, 'done');
    assert.equal(webTimeout, 90000);
    assert.equal(apiTimeout, 40000);
});

