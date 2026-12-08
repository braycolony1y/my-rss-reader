import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { createArticlePresentation } from '../src/articles/presentation.js';
import { normalizeBlockedText } from '../src/filters/content-filter.js';

const story = {
    link: 'https://example.test/s1', clusterId: 'c1', title: 'VinFast khởi công nhà máy xe điện tại Hà Tĩnh', content: 'Dự án VinFast.',
    relatedArticles: [{ link: 'https://example.test/s2', title: 'Nhà máy VinFast Hà Tĩnh' }],
};
const other = { link: 'https://example.test/o1', title: 'Giá vàng tăng', relatedArticles: [] };

async function setup({ keywords = ['giá vàng'], suggestions = [{ keyword: 'vinfast' }, { keyword: 'hà tĩnh' }], failSuggest = false } = {}) {
    const calls = [];
    let stored = [...keywords];
    const fetch = async (url, options = {}) => {
        const path = String(url);
        calls.push({ path, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
        if (path.startsWith('/api/content-filters/suggest')) {
            if (failSuggest) return new Response('<html>Service unavailable</html>', { status: 503 });
            return { ok: true, json: async () => ({ title: story.title, suggestions }) };
        }
        if (path === '/api/content-filter-settings/changes/v1') {
            let added = [];
            if (options.method === 'POST') {
                const { add, remove } = JSON.parse(options.body);
                added = add.filter(keyword => !stored.includes(keyword));
                stored = [...stored.filter(keyword => !remove.includes(keyword)), ...added];
            }
            return { ok: true, json: async () => ({ ok: true, version: 1, keywords: stored, added }) };
        }
        if (path === '/api/toggle') return { ok: true };
        throw new Error('unexpected ' + path);
    };
    const context = vm.createContext({ console, crypto, AbortController, setTimeout, clearTimeout, fetch, URLSearchParams,
        window: { innerWidth: 1440, innerHeight: 900 }, document: { querySelector: () => null, activeElement: null } });
    vm.runInContext(await readFile('public/js/feeds/reading-state.js', 'utf8'), context);
    vm.runInContext(await readFile('public/js/vietnamese-text.cjs', 'utf8'), context);
    vm.runInContext(await readFile('public/js/smart/feedback-picker.js', 'utf8') + '\nthis.factory = ReaderSmartFeedback;', context);
    const ui = context.factory.create();
    const states = vm.runInContext('ReaderFeedsReadingState.create()', context);
    const toggles = [];
    Object.assign(ui, {
        ...states,
        selectedFilterType: 'smart', articles: [story, other], hiddenStates: [], blockedKeywords: [], blockedKeywordsDraft: [], contentFilterSettingsOpen: false,
        unreadCounts: { total: 2, feeds: {}, categories: {} },
        $nextTick: () => {}, stripHtml: value => value,
        normalizeKeywordPhrase: value => String(value || '').normalize('NFKC').toLowerCase().trim(),
        normalizeKeywordList(values) { return [...new Set(values.map(value => this.normalizeKeywordPhrase(value)).filter(Boolean))]; },
        async toggleState(list, article) {
            toggles.push([list, article]);
            return states.toggleState.call(this, list, article);
        },
        fetchData: async () => ({ ok: true }), openContentFilterSettings() { this.opened = true; },
    });
    const feedbackWrites = [];
    const proxies = new WeakMap();
    // Alpine wraps assigned objects on read. Mutations to a retained raw object bypass its effects.
    const reactiveUi = new Proxy(ui, {
        get(target, key, receiver) {
            const value = Reflect.get(target, key, receiver);
            if ((key !== 'feedbackSession' && key !== 'feedbackToast') || !value) return value;
            if (!proxies.has(value)) {
                proxies.set(value, new Proxy(value, {
                    set(state, field, next) {
                        feedbackWrites.push(field);
                        return Reflect.set(state, field, next);
                    },
                }));
            }
            return proxies.get(value);
        },
    });
    return { ui: reactiveUi, feedbackWrites, calls, toggles, stored: () => stored, context };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

test('opening loads suggestions as unselected chips and the preview line stays empty until something is chosen', async () => {
    const { ui, calls, feedbackWrites } = await setup();
    ui.openSmartFeedback(story, {});
    assert.equal(ui.feedbackSession.loading, true);
    await settle();
    assert.equal(ui.feedbackSession.loading, false);
    assert.ok(feedbackWrites.includes('loading'), 'loading must update through the reactive session');
    assert.ok(feedbackWrites.includes('chips'), 'chips must update through the reactive session');
    assert.deepEqual(JSON.parse(JSON.stringify(ui.feedbackSession.chips)), [
        { keyword: 'vinfast', typed: false, selected: false }, { keyword: 'hà tĩnh', typed: false, selected: false }]);
    assert.match(calls[0].path, /^\/api\/content-filters\/suggest\?link=https%3A%2F%2Fexample\.test%2Fs1&clusterId=c1$/);
    assert.equal(ui.feedbackPreviewText, '');
    assert.equal(ui.feedbackConfirmLabel, 'Hide this story');
    ui.toggleFeedbackChip(ui.feedbackSession.chips[0]);
    assert.equal(ui.feedbackPreviewText, '1 story in view would be hidden');
    assert.equal(ui.feedbackConfirmLabel, 'Apply content filters');
});

test('a matching Nhân Dân lead hides a six-article story in the preview and after saving', async () => {
    const { ui, stored } = await setup();
    const article = {
        ...story,
        title: 'Tôn vinh bản sắc văn hóa, nâng tầm thương hiệu tôm Cà Mau',
        feedTitle: 'Nhân Dân',
        content: '',
        pubDate: new Date().toISOString(),
        smartCategory: 'news_vietnam',
        verification: { method: 'test' },
        relatedArticles: [
            { link: 'https://example.test/festival', title: 'Khai mạc Festival tôm Cà Mau năm 2026' },
            { link: 'https://example.test/coverage', title: 'Cà Mau lan tỏa bản sắc văn hóa' },
            { link: 'https://example.test/growth', title: 'Cà Mau phát triển ngành tôm' },
            { link: 'https://example.test/market', title: 'Đưa tôm Cà Mau ra thị trường quốc tế' },
            { link: 'https://example.test/visitors', title: 'Festival tôm thu hút khách đến Cà Mau' },
        ],
    };
    ui.articles = [article];
    ui.openSmartFeedback(article, {});
    ui.feedbackSession.input = 'tôn vinh bản sắc văn hóa';
    assert.equal(ui.feedbackPreviewText, '1 story in view would be hidden');
    ui.addFeedbackInput();
    assert.equal(ui.feedbackPreviewText, '1 story in view would be hidden');

    // Use the same presentation path that runs after saving to Content filters.
    const state = { smartClusters: [article], smartRawArticles: [], smartClusterVersion: 'fixture' };
    const presentation = createArticlePresentation({
        env: { RSS_DATA: { get: async key => key === 'blockedArticleKeywords' ? stored() : state[key] } },
        rankingVectors: { revision: 0, get: () => null, warm: async () => {} },
    });
    await presentation.startStoriesRanking();
    ui.fetchData = () => assert.fail('feedback must not reload the feed');
    await ui.confirmSmartFeedback();
    assert.deepEqual(stored(), ['giá vàng', 'tôn vinh bản sắc văn hóa']);
    assert.equal(ui.isSmartFeedbackHidden(article), true);
    assert.equal(ui.articles[0], article);
    await presentation.serveSmartData({ query: { filterValue: article.smartCategory } }, {
        setHeader() {},
        json(data) { assert.deepEqual(data.articles, []); }
    });
    ui.dismissFeedbackToast();
});

test('the popup counts matching members while keeping the story visible when its lead is clean', async () => {
    const { ui } = await setup();
    const article = {
        ...story,
        relatedArticles: [
            { link: 'https://example.test/festival', title: 'Khai mạc Festival tôm Cà Mau năm 2026' },
            ...story.relatedArticles,
        ],
    };
    ui.articles = [article];
    ui.openSmartFeedback(article, {});
    ui.feedbackSession.input = 'festival tôm';
    assert.equal(ui.feedbackPreviewText, '0 stories in view would be hidden. 1 matching article would be removed from a story with other coverage.');
    ui.blockedKeywords = ['festival tôm'];
    assert.equal(ui.isSmartFeedbackHidden(article), false);
});

test('the popup checks the stored lead when a manual hide has promoted a related article', async () => {
    const { ui } = await setup();
    const article = {
        ...story,
        title: 'Khai mạc Festival tôm Cà Mau năm 2026',
        content: '',
        contentFilterLeadTexts: ['tôn vinh bản sắc văn hóa'],
    };
    ui.articles = [article];
    ui.openSmartFeedback(article, {});
    ui.feedbackSession.input = 'festival tôm';
    assert.equal(ui.feedbackPreviewText, '0 stories in view would be hidden. 1 matching article would be removed from a story with other coverage.');
    ui.feedbackSession.input = 'tôn vinh bản sắc văn hóa';
    assert.equal(ui.feedbackPreviewText, '1 story in view would be hidden');
    ui.blockedKeywords = ['tôn vinh bản sắc văn hóa'];
    assert.equal(ui.isSmartFeedbackHidden(article), true);
    ui.blockedKeywords = [];
    article.relatedArticles = [];
    ui.feedbackSession.input = 'festival tôm';
    assert.equal(ui.feedbackPreviewText, '1 story in view would be hidden');
});

test('preview uses server normalization for decimal, hex and named entities and Unicode composition', async t => {
    const { ui, context } = await setup();
    const { window } = new JSDOM();
    t.after(() => window.close());
    context.document.createElement = window.document.createElement.bind(window.document);
    const article = { ...other, content: '<p>T&#244;n vinh bản sắc văn h&#xF3;a&nbsp;&hellip;</p>' };
    assert.equal(context.factory.plain(article.content), normalizeBlockedText(article.content));
    ui.articles = [article];
    ui.openSmartFeedback(article, {});
    ui.feedbackSession.input = 'TÔN VINH BẢN SẮC VĂN HÓA'.normalize('NFD');
    assert.equal(ui.feedbackPreviewText, '1 story in view would be hidden');
    ui.feedbackSession.input = 'tôn vinh bản sắc văn hoá';
    assert.equal(ui.feedbackPreviewText, '1 story in view would be hidden');
    ui.feedbackSession.input = 'tôn vinh bản sắc văn hoa';
    assert.equal(ui.feedbackPreviewText, '0 stories in view would be hidden');
    ui.feedbackSession.input = 't&ocirc;n vinh bản sắc văn hóa';
    assert.equal(ui.feedbackPreviewText, '1 story in view would be hidden');
    article.content = 'The same card was refreshed with different article text.';
    assert.equal(ui.feedbackPreviewText, '0 stories in view would be hidden');
});

test('typed text becomes chips on comma, Enter or the Add button; duplicates re-select instead of repeating', async () => {
    const { ui } = await setup();
    ui.openSmartFeedback(story, {});
    await settle();
    ui.feedbackSession.input = 'Tesla Model Y';
    let prevented = 0;
    ui.onFeedbackInputKeydown({ key: ',', preventDefault: () => prevented++ });
    assert.equal(prevented, 1);
    ui.feedbackSession.input = 'vinfast, xe điện ,';
    ui.addFeedbackInput();
    const chips = JSON.parse(JSON.stringify(ui.feedbackSession.chips));
    assert.deepEqual(chips.map(c => [c.keyword, c.typed, c.selected]), [
        ['vinfast', false, true], ['hà tĩnh', false, false], ['tesla model y', true, true], ['xe điện', true, true]]);
    ui.onFeedbackInputKeydown({ key: 'a', preventDefault: () => assert.fail('only Enter and comma add') });
    ui.removeFeedbackChip(ui.feedbackSession.chips[2]);
    assert.equal(ui.feedbackSession.chips.length, 3);
});

test('confirm adds only new keywords to Content filters, hides cards at once and Undo removes just those entries', async () => {
    const { ui, calls, stored } = await setup({ keywords: ['giá vàng', 'vinfast'] });
    ui.openSmartFeedback(story, {});
    await settle();
    ui.toggleFeedbackChip(ui.feedbackSession.chips[0]);
    ui.toggleFeedbackChip(ui.feedbackSession.chips[1]);
    ui.feedbackSession.input = 'Nhà Máy';
    await ui.confirmSmartFeedback();
    assert.equal(ui.feedbackSession, null);
    assert.deepEqual(stored(), ['giá vàng', 'vinfast', 'hà tĩnh', 'nhà máy']);
    const post = calls.find(call => call.method === 'POST');
    assert.deepEqual(post.body, { add: ['vinfast', 'hà tĩnh', 'nhà máy'], remove: [], tonePlacement: true });
    assert.equal(calls.some(call => call.path === '/api/content-filter-settings' && call.method === 'GET'), false);
    assert.deepEqual(JSON.parse(JSON.stringify(ui.feedbackToast.added)), ['hà tĩnh', 'nhà máy']);
    assert.match(ui.feedbackToast.message, /Content filters applied for/);
    assert.deepEqual(JSON.parse(JSON.stringify(ui.blockedKeywords)), ['giá vàng', 'vinfast', 'hà tĩnh', 'nhà máy']);
    // Another edit made meanwhile survives Undo.
    await ui.changeContentFilterKeywords({ add: ['bitcoin'] });
    await ui.undoSmartFeedback();
    assert.deepEqual(stored(), ['giá vàng', 'vinfast', 'bitcoin']);
    assert.equal(ui.feedbackToast, null);
});

test('Apply closes immediately, restores cards on failure and retries the original keywords', async () => {
    const { ui, context } = await setup();
    ui.openSmartFeedback(story, {});
    await settle();
    ui.toggleFeedbackChip(ui.feedbackSession.chips[0]);
    const gate = Promise.withResolvers();
    const fetch = context.fetch;
    context.fetch = (url, options) => options.method === 'POST' ? gate.promise : fetch(url, options);
    ui.fetchData = () => assert.fail('feedback must not reload the feed');
    const saving = ui.confirmSmartFeedback();
    assert.equal(ui.feedbackSession, null);
    assert.equal(ui.feedbackPreviewText, '');
    assert.equal(ui.feedbackToast, null);
    assert.equal(ui.isSmartFeedbackHidden(story), true);
    assert.equal(ui.isSmartFeedbackHidden(other), false);
    ui.openSmartFeedback(other, {});
    const nextDialog = ui.feedbackSession;
    nextDialog.input = 'giá vàng';
    assert.equal(ui.isSmartFeedbackHidden(story), true);
    gate.resolve({ ok: false });
    await saving;
    assert.equal(ui.isSmartFeedbackHidden(story), false);
    assert.match(ui.feedbackFailures[0].message, /Could not apply filters for “vinfast”/);
    assert.equal(ui.feedbackToast, null);
    assert.equal(ui.feedbackSession, nextDialog);
    assert.equal(nextDialog.input, 'giá vàng');
    assert.equal(ui.feedbackMessage, '');

    context.fetch = fetch;
    const retrying = ui.retrySmartFeedback();
    assert.equal(ui.isSmartFeedbackHidden(story), true);
    await retrying;
    assert.equal(ui.feedbackFailures.length, 0);
    assert.match(ui.feedbackToast.message, /Content filters applied for “vinfast”/);
    assert.equal(ui.feedbackSession, nextDialog);
    ui.cancelSmartFeedback();
    ui.dismissFeedbackToast();
});

test('overlapping applies stay hidden and save in order, and Undo queues behind the second apply', async () => {
    const { ui, context, stored } = await setup({ keywords: [] });
    const gates = [Promise.withResolvers(), Promise.withResolvers()];
    const fetch = context.fetch;
    const posts = [];
    context.fetch = async (url, options) => {
        if (options.method === 'POST') {
            posts.push(JSON.parse(options.body));
            await gates[posts.length - 1]?.promise;
        }
        return fetch(url, options);
    };
    ui.openSmartFeedback(story, {});
    ui.feedbackSession.input = 'vinfast';
    const first = ui.confirmSmartFeedback();
    ui.openSmartFeedback(other, {});
    ui.feedbackSession.input = 'giá vàng';
    const second = ui.confirmSmartFeedback();
    assert.equal(ui.feedbackSession, null);
    assert.equal(ui.isSmartFeedbackHidden(story), true);
    assert.equal(ui.isSmartFeedbackHidden(other), true);
    assert.equal(ui.feedbackToast, null);
    assert.deepEqual(posts, [{ add: ['vinfast'], remove: [], tonePlacement: true }]);

    gates[0].resolve();
    await first;
    assert.deepEqual(stored(), ['vinfast']);
    assert.deepEqual([...ui.feedbackToast.added], ['vinfast']);
    assert.deepEqual(posts[1], { add: ['giá vàng'], remove: [], tonePlacement: true });
    const undo = ui.undoSmartFeedback();
    assert.equal(posts.length, 2);
    assert.equal(ui.isSmartFeedbackHidden(story), false);
    assert.equal(ui.isSmartFeedbackHidden(other), true);
    gates[1].resolve();
    await second;
    await undo;
    assert.deepEqual(posts[2], { add: [], remove: ['vinfast'], tonePlacement: true });
    assert.deepEqual(stored(), ['giá vàng']);
    assert.deepEqual([...ui.feedbackToast.added], ['giá vàng'], 'Undo completion preserves the second success toast');
    ui.dismissFeedbackToast();
});

test('with no keyword chosen the default action hides just this story, and Undo restores it', async () => {
    const { ui, calls, toggles } = await setup();
    const article = { ...story, originalLink: 'https://news.google.com/read/stable' };
    ui.openSmartFeedback(article, {});
    await settle();
    const suggestionUrl = new URL(calls[0].path, 'https://reader.test');
    assert.equal(suggestionUrl.searchParams.get('originalLink'), article.originalLink);
    await ui.confirmSmartFeedback();
    assert.deepEqual(toggles.map(([list, article]) => [list, article.link]), [['hiddenStates', story.link]]);
    assert.ok(!calls.some(call => call.path === '/api/content-filter-settings'));
    assert.equal(ui.isSmartFeedbackHidden(story), true);
    assert.equal(ui.hiddenStateAliases[article.originalLink], article.link);
    assert.equal(ui.hiddenArticleCount(), 1);
    await ui.undoSmartFeedback();
    assert.deepEqual(toggles.map(([list, article]) => [list, article.link]), [['hiddenStates', story.link], ['hiddenStates', story.link]]);
    assert.equal(ui.isSmartFeedbackHidden(story), false);
    assert.equal(Object.hasOwn(ui.hiddenStateAliases, article.originalLink), false);
    assert.equal(ui.hiddenArticleCount(), 0);
});

test('hiding and undoing a repaired story honor its wrapper alias', async () => {
    const { ui, toggles } = await setup();
    const article = { ...story, originalLink: 'https://news.google.com/read/stable' };
    ui.hiddenStates = [article.originalLink];
    ui.openSmartFeedback(article, {});
    await settle();
    await ui.confirmSmartFeedback();
    assert.equal(toggles.length, 0, 'the wrapper already hides this story');
    await ui.undoSmartFeedback();
    assert.equal(toggles.length, 1);
    assert.equal(toggles[0][1].originalLink, article.originalLink);
    assert.equal(ui.hiddenStates.length, 0);
});

test('a non-JSON HTTP error clears reactive loading and still allows typing', async () => {
    const { ui, calls, feedbackWrites } = await setup({ failSuggest: true });
    ui.openSmartFeedback(story, {});
    await settle();
    assert.equal(ui.feedbackSession.failed, true);
    assert.equal(ui.feedbackSession.loading, false);
    assert.ok(feedbackWrites.includes('failed'));
    assert.ok(feedbackWrites.includes('loading'));
    assert.match(ui.feedbackMessage, /type your own/);
    ui.feedbackSession.input = 'bitcoin';
    assert.equal(ui.addFeedbackInput(), 1);
    ui.cancelSmartFeedback();
    assert.equal(ui.feedbackSession, null);
    ui.openSmartFeedback(story, {});
    ui.feedbackContextChanged();
    assert.equal(ui.feedbackSession, null);
    assert.ok(calls.every(call => call.method === 'GET'));
});

test('a reactive feedback toast expires', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { ui, context } = await setup();
    ui.showFeedbackToast({ kind: 'story', message: 'Story hidden.' });
    assert.equal(ui.feedbackToast.message, 'Story hidden.');
    t.mock.timers.tick(context.factory.toastMs);
    assert.equal(ui.feedbackToast, null);
});

test('focus stays inside the dialog on Tab', async () => {
    const { ui, context } = await setup();
    const nodes = [{ focus() { context.document.activeElement = this; } }, { focus() { context.document.activeElement = this; } }];
    for (const node of nodes) node.getClientRects = () => [1];
    const panel = { querySelectorAll: () => nodes };
    context.document.activeElement = nodes[1];
    let prevented = false;
    ui.trapFeedbackFocus({ key: 'Tab', shiftKey: false, currentTarget: panel, preventDefault: () => { prevented = true; } });
    assert.ok(prevented);
    assert.equal(context.document.activeElement, nodes[0]);
});
