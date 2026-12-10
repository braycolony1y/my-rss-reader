import { readReaderClientSource, readReaderHtml } from './helpers/reader-source.js';
import { JSDOM } from 'jsdom';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { afterEach } from 'node:test';

const readerTimers = new Set();
afterEach(() => {
    for (const timer of readerTimers) clearTimeout(timer);
    readerTimers.clear();
});
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

function createReaderApp(hash = '#category/Forum') {
    const code = readReaderClientSource();
    const storage = { getItem: () => null, setItem: () => {} };
    const location = { hash, pathname: '/', search: '' };
    const historyCalls = [];
    const updateLocation = (method, state, title, url) => {
        historyCalls.push({ method, url });
        location.hash = url.slice(url.indexOf('#'));
    };
    const history = {
        state: null,
        pushState: (...args) => updateLocation('push', ...args),
        replaceState: (...args) => updateLocation('replace', ...args)
    };
    const window = {
        innerWidth: 1200,
        location,
        history,
        speechSynthesis: { cancel() {}, getVoices: () => [] },
        addEventListener() {}
    };
    const document = {
        cookie: '',
        body: { style: {} },
        getElementById: () => null,
        addEventListener() {}
    };
    const context = {
        window,
        location,
        crypto: webcrypto,
        document,
        navigator: { maxTouchPoints: 0 },
        localStorage: storage,
        sessionStorage: storage,
        URL,
        URLSearchParams,
        AbortController,
        AbortSignal,
        console,
        setTimeout(callback, delay, ...args) {
            const timer = setTimeout(callback, delay, ...args);
            readerTimers.add(timer);
            return timer;
        },
        clearTimeout,
        setInterval: () => 0,
        clearInterval,
        fetch: async () => ({ ok: false }),
        performance: { now: () => 0 },
        requestAnimationFrame: callback => callback(),
        cancelAnimationFrame() {},
        confirm: () => false,
        alert() {}
    };

    vm.createContext(context);
    // TEST_MUTATION_OBSERVER_STUB_V1
    // Browser API shim for the VM test environment only.
    // Production browsers provide MutationObserver natively.
    if (typeof context.MutationObserver === 'undefined') {
        context.MutationObserver = class MutationObserver {
            constructor(callback) {
                this.callback = callback;
            }
            observe() {}
            disconnect() {}
            takeRecords() { return []; }
        };
    }

    vm.runInContext(code, context);
    return { app: vm.runInContext('rssApp()', context), location, historyCalls, document, context };
}

test('Reddit opens directly in a new tab on desktop, mobile and related-article navigation', async () => {
    for (const mobile of [false, true]) {
        const { app, context, historyCalls } = createReaderApp();
        const opened = [];
        const requests = [];
        const article = { link: 'https://old.reddit.com/r/test/comments/abc/story/' };
        context.window.open = (...args) => opened.push(args);
        context.fetch = async (url, { body } = {}) => {
            requests.push({ url, body });
            return { ok: true };
        };
        app.isMobile = mobile;
        app.handleCardClick(article, { preventDefault() {} });
        assert.equal(app.readStates.has(article.link), true);
        app.readStates.clear();
        await app.openRelatedArticle(article);
        assert.equal(app.readStates.has(article.link), true);
        assert.equal(opened.length, 2);
        assert.deepEqual(opened[0], [article.link, '_blank', 'noopener,noreferrer']);
        assert.deepEqual(opened[1], opened[0]);
        assert.equal(historyCalls.length, 0);
        assert.equal(app.articleOverlayOpen, false);
        app.handleCardHover(article);
        app.prefetchArticlesList([article]);
        assert.equal(app.prefetchQueue.length, 0);
        assert.deepEqual(requests.map(({ url }) => url), ['/api/toggle', '/api/toggle']);
        for (const { body } of requests) {
            assert.deepEqual(JSON.parse(body), { link: article.link, list: 'readStates', forceAdd: true });
        }
    }
});

test('article body applies safe new-tab attributes to HTTP links from any source', t => {
    const { app, context } = createReaderApp();
    const { window } = new JSDOM(`
        <a id="outside" href="https://publisher.example/">Outside the reader</a>
        <div class="article-rendered-content">
            <div class="voz-post-body">
                <a id="post" href="https://voz.vn/t/thread.1303791/post-44533148">VOZ post</a>
            </div>
            <a id="publisher" href="http://publisher.example/story" target="_self" rel="nofollow OpEnEr">Publisher article</a>
            <a id="protocol-relative" href="//publisher.example/story">Protocol-relative link</a>
            <a id="relative" href="/story">Relative link</a>
            <a id="fragment" href="#post">Jump to post</a>
            <a id="email" href="mailto:editor@publisher.example">Email</a>
        </div>`, { url: 'https://reader.example/#category/Forum' });
    t.after(() => window.close());
    context.document = window.document;
    const root = window.document.querySelector('.article-rendered-content');
    const attributes = id => {
        const link = window.document.getElementById(id);
        return [link.getAttribute('target'), link.getAttribute('rel')];
    };

    app.prepareArticleLinks(root);
    app.prepareArticleLinks(root);

    for (const id of ['post', 'protocol-relative', 'relative']) {
        assert.deepEqual(attributes(id), ['_blank', 'noopener noreferrer']);
    }
    assert.deepEqual(attributes('publisher'), ['_blank', 'nofollow noopener noreferrer']);
    for (const id of ['fragment', 'email', 'outside']) {
        assert.deepEqual(attributes(id), [null, null]);
    }
});

test('article body keeps related-card navigation and lets hyperlinks use native clicks', t => {
    const { app, context } = createReaderApp();
    const { window } = new JSDOM(`
        <div class="article-rendered-content">
            <div class="embedded-suggested-card">
                <a id="related" href="https://publisher.example/related"><span>Related article</span></a>
            </div>
            <div class="bbCodeBlock--unfurl" data-url="https://publisher.example/preview">
                <a id="link" href="https://publisher.example/story"><span>Publisher article</span></a>
                <a id="fragment" class="styled-rel-card" href="#section">Jump to section</a>
                <span id="preview">Preview</span>
            </div>
        </div>`, { url: 'https://reader.example/#category/Forum' });
    t.after(() => window.close());
    context.document = window.document;
    const opened = [];
    const related = [];
    context.window.open = (...args) => opened.push(args);
    app.openArticleOverlay = (article, options) => related.push([article.link, options.stack]);

    let intercepted;
    window.document.querySelector('.article-rendered-content').addEventListener('click', event => {
        app.handleArticleClick(event);
        intercepted = event.defaultPrevented;
        event.preventDefault();
    });
    const click = (selector, options) => {
        window.document.querySelector(selector).dispatchEvent(new window.MouseEvent('click', {
            bubbles: true, cancelable: true, ...options
        }));
        return intercepted;
    };

    assert.equal(click('#related span'), true);
    assert.equal(click('#related span', { ctrlKey: true }), false);
    assert.deepEqual(related, [['https://publisher.example/related', true]]);
    assert.equal(click('#link span'), false);
    assert.equal(click('#link span', { metaKey: true }), false);
    assert.equal(click('#fragment'), false);
    assert.equal(click('#preview'), true);
    assert.deepEqual(opened, [['https://publisher.example/preview', '_blank', 'noopener,noreferrer']]);
});

test('VOZ background refresh applies new-tab attributes without treating them as new posts', async t => {
    const { app, context } = createReaderApp();
    const url = 'https://voz.vn/t/thread.1303791';
    const post = id => `<div class="voz-post" data-absolute-post-id="${id}"><a href="${url}/post-${id}">Reply</a></div>`;
    const { window } = new JSDOM(
        `<div id="overlay-scroll-container"><div class="article-rendered-content">${post(1)}</div></div>`,
        { url: 'https://reader.example/#category/Forum' }
    );
    t.after(() => window.close());
    context.document = window.document;
    context.DOMParser = window.DOMParser;
    const writes = [];
    context.localStorage.setItem = (...args) => writes.push(args);
    app.articleOverlayOpen = true;
    app.overlayRequestId = 'live-thread';
    app.overlayArticle = { link: url };
    app.overlayPagination = { currentPage: 1, nextUrl: null };
    app.boardFolderFor = () => null;
    app.probeVozLiveContinuationFromTail = async () => null;
    app.hydrateTwitterEmbeds = () => {};
    const root = window.document.querySelector('.article-rendered-content');
    app.prepareArticleLinks(root);

    let freshContent = post(1);
    app.fetchThreadPage = async () => ({ url, content: freshContent, pagination: app.overlayPagination });
    await app.checkVozNewPostsInBackground(url);
    assert.equal(writes.length, 0);
    assert.equal(root.querySelector('a').target, '_blank');

    freshContent += post(2);
    await app.checkVozNewPostsInBackground(url);
    const newLink = root.querySelector('[data-absolute-post-id="2"] a');
    assert.equal(newLink.target, '_blank');
    assert.equal(newLink.rel, 'noopener noreferrer');
    assert.equal(writes.length, 1);
});

test('VOZ live verification leaves the saved page readable and rechecks in place after remote clearance', async t => {
    const { app, context } = createReaderApp();
    const url = 'https://voz.vn/t/thread.1303791';
    const post = id => `<div class="voz-post" data-absolute-post-id="${id}">Post ${id}</div>`;
    const { window } = new JSDOM(
        `<div id="overlay-scroll-container"><div class="article-rendered-content">${post(1)}</div></div>`
    );
    t.after(() => window.close());
    context.document = window.document;
    context.DOMParser = window.DOMParser;
    const notices = context.window.ReaderPublisherVerification;
    app.articleOverlayOpen = true;
    app.overlayRequestId = 'cached-thread';
    app.overlayArticle = { link: url };
    app.overlayContent = post(1);
    app.overlayPagination = { currentPage: 1, nextUrl: null };
    app.openArticleOverlay = () => assert.fail('Retry must keep the saved reader open');
    app.hydrateTwitterEmbeds = () => {};
    app.remoteVerificationAvailable = true;
    const oldTail = Promise.withResolvers();
    const noticeShown = Promise.withResolvers();
    const apply = notices.applyVozBackground.bind(notices);
    notices.applyVozBackground = (...args) => { apply(...args); noticeShown.resolve(); };
    const attempts = [];
    let cleared = false, ticket;
    context.fetch = async (endpoint, options) => {
        if (endpoint === '/api/remote-view/ticket') {
            ticket = JSON.parse(options.body);
            return { ok: false, status: 503, json: async () => ({ error: 'Test ticket response' }) };
        }
        const query = new URL(endpoint, 'https://reader.example').searchParams;
        assert.equal(query.get('frontier'), '1');
        assert.equal(query.get('bypassBoardCache'), '1');
        assert.equal(query.get('bypassCache'), 'true');
        attempts.push(query.get('requestId'));
        if (query.get('url') !== url) {
            return cleared ? { ok: false, json: async () => ({ code: 'VOZ_PAGE_UNAVAILABLE' }) } : oldTail.promise;
        }
        return { ok: true, json: async () => cleared
            ? { content: post(1) + post(2), url, pagination: { currentPage: 1 } }
            : { content: post(1), cached: true, liveRefreshFailed: true, publisherVerification: { url, remoteEligible: true } } };
    };

    const check = app.checkVozNewPostsInBackground(url);
    await noticeShown.promise;
    const notice = app.overlayProgress.publisherVerification;
    assert.equal(notice.backgroundVoz, true);
    assert.equal(app.overlayContent, post(1));
    assert.equal(app.overlayError, null);
    assert.equal(app.isLoadingOverlay, false);
    await notices.openRemote(app);
    assert.equal(ticket.requestId, notice.requestId);
    assert.equal(ticket.url, url);
    assert.notEqual(ticket.requestId, app.overlayRequestId);
    cleared = true;
    await notices.applyClearance(app, app.overlayRequestId, ticket.requestId);
    assert.match(app.overlayContent, /Post 2/);
    assert.equal(app.overlayProgress.publisherVerification, null);
    assert.equal(new Set(attempts).size, 4, 'retry uses fresh requests even while the previous tail check is pending');

    oldTail.resolve({ ok: false, json: async () => ({ error: 'Verification required', publisherVerification: { url } }) });
    await check;
    assert.equal(app.overlayProgress.publisherVerification, null);
});

test('VOZ verification from a failed tail probe stays scoped to the open page', async () => {
    const { app, context } = createReaderApp();
    const url = 'https://voz.vn/t/thread.1303791';
    app.articleOverlayOpen = true;
    app.overlayRequestId = 'first-page';
    app.overlayArticle = { link: url };
    app.overlayContent = '<div class="voz-post">Saved post</div>';
    app.overlayPagination = { currentPage: 1 };
    const data = { error: 'Verification required', publisherVerification: { url: url + '/page-2' } };
    let gate;
    context.fetch = async endpoint => {
        const target = new URL(endpoint, 'https://reader.example').searchParams.get('url');
        if (target === url) return { ok: false, json: async () => ({ error: 'Offline' }) };
        await gate;
        return { ok: false, json: async () => data };
    };
    await app.checkVozNewPostsInBackground(url);
    assert.equal(app.overlayProgress.publisherVerification.url, data.publisherVerification.url);
    assert.match(app.overlayContent, /Saved post/);

    const release = Promise.withResolvers();
    gate = release.promise;
    const pending = app.checkVozNewPostsInBackground(url);
    app.overlayRequestId = 'next-article';
    app.overlayProgress = { message: 'Loading' };
    release.resolve();
    await pending;
    assert.equal(app.overlayProgress.publisherVerification, undefined);
});

test('a timed-out VOZ live check can show verification already reported in progress', async () => {
    const { app, context } = createReaderApp();
    const url = 'https://voz.vn/t/thread.1303791';
    app.articleOverlayOpen = true;
    app.overlayRequestId = 'saved-thread';
    app.overlayArticle = { link: url };
    const timer = context.setTimeout;
    context.setTimeout = (fn, ms) => timer(fn, ms === 35_000 ? 0 : ms);
    let liveRequestId;
    context.fetch = async (endpoint, { signal }) => {
        const request = new URL(endpoint, 'https://reader.example');
        if (request.pathname === '/api/article-content-progress') {
            assert.equal(request.searchParams.get('id'), liveRequestId);
            return { ok: true, json: async () => ({ publisherVerification: { url } }) };
        }
        if (request.searchParams.get('url') !== url) {
            return { ok: false, json: async () => ({ code: 'VOZ_PAGE_UNAVAILABLE' }) };
        }
        liveRequestId = request.searchParams.get('requestId');
        return new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
    };
    await app.checkVozNewPostsInBackground(url);
    assert.equal(app.overlayProgress.publisherVerification.requestId, liveRequestId);
});

test('article permalink appends one encoded source URL to the active category', () => {
    const { app, location, historyCalls } = createReaderApp();
    const article = { link: 'https://voz.vn/t/example.1273480/unread' };
    app.selectedFilterType = 'category';
    app.selectedFilterValue = 'Forum';

    app.updateArticleRoute(article);
    app.updateArticleRoute(article);

    assert.equal(location.hash, '#category/Forum?article=https%3A%2F%2Fvoz.vn%2Ft%2Fexample.1273480%2Funread');
    assert.equal((location.hash.match(/\?article=/g) || []).length, 1);
    assert.equal(historyCalls.length, 1);
    assert.deepEqual({ ...app.getFilterFromHash() }, {
        type: 'category',
        value: 'Forum',
        articleUrl: article.link
    });
});

test('article permalinks discard trailing copied punctuation', () => {
    const malformed = 'https://tienphong.vn/story-post1870739.tpo)';
    const { app, location } = createReaderApp(`#smart/news_vietnam?article=${encodeURIComponent(malformed)}`);

    assert.equal(
        app.articleRouteUrl(malformed),
        'https://tienphong.vn/story-post1870739.tpo'
    );
    assert.equal(
        app.getFilterFromHash().articleUrl,
        'https://tienphong.vn/story-post1870739.tpo'
    );

    app.selectedFilterType = 'smart';
    app.selectedFilterValue = 'news_vietnam';
    app.updateArticleRoute(malformed, true);
    assert.equal(
        location.hash,
        '#smart/news_vietnam?article=https%3A%2F%2Ftienphong.vn%2Fstory-post1870739.tpo'
    );
});

test('VOZ state variants count as one hidden article', () => {
    const { app } = createReaderApp();
    app.hiddenStates = [
        'https://voz.vn/t/example.1273480/unread',
        'https://voz.vn/t/example.1273480/post-123456',
        'https://voz.vn/t/example.1273480/page-2'
    ];

    assert.equal(app.hiddenArticleCount(), 1);
});

test('folder links round-trip spaces, slashes, percent signs and article markers', () => {
    const { app, location } = createReaderApp();
    app.selectedFilterType = 'board';
    app.selectedFilterValue = 'Research / 100% ?article= café';
    location.hash = app.filterHash();
    assert.equal(app.getFilterFromHash().value, app.selectedFilterValue);
    assert.equal(app.getFilterFromHash().articleUrl, '');
    assert.ok(location.hash.includes('%2F'));
    assert.ok(location.hash.includes('%3Farticle%3D'));
});

test('keyword editor keeps phrases intact, supports in-place edits and removal', () => {
    const { app } = createReaderApp();
    const rule = { keywords: [] };
    const input = { value: ' Vision Pro headset ' };
    app.addCacheKeyword(rule, input);
    assert.deepEqual(Array.from(rule.keywords), ['vision pro headset']);
    assert.equal(input.value, '');
    app.editCacheKeyword(rule, 0, { value: 'Apple Vision Pro' });
    assert.deepEqual(Array.from(rule.keywords), ['apple vision pro']);
    app.addCacheKeyword(rule,{value:'APPLE VISION PRO'});
    assert.equal(rule.keywords.length,1);
    app.editCacheKeyword(rule, 0, { value: '' });
    assert.equal(rule.keywords.length, 0);
});


test('source-relative time advances without fetching a publisher and exact dates remain accessible', () => {
    const { app, document } = createReaderApp();
    const el = { dataset: { sourceTime: '2026-09-07T03:42:00Z', timeKind: 'created', timeExact: 'false' }, setAttribute() {} };
    document.querySelectorAll = () => [el];
    app.clockNow = Date.parse('2026-09-07T04:09:00Z');app.updateSourceTimes();
    assert.equal(el.textContent, '27 minutes ago');
    app.clockNow += 3600000;app.updateSourceTimes();
    assert.equal(el.textContent, '1 hour ago');
    el.dataset.timeExact = 'true';app.updateSourceTimes();
    assert.equal(el.textContent, '1 hour ago');
    el.dataset.timeKind = 'cached';app.updateSourceTimes();
    assert.equal(el.textContent, '1 hour ago');
    assert.doesNotMatch(el.title, /cached|Created/);
    app.toggleSourceTime({target:{closest:()=>el},preventDefault(){},stopPropagation(){}});
    assert.match(el.textContent, /2026/);
    assert.doesNotMatch(el.textContent, /cached|ago/);
    app.toggleSourceTime({target:{closest:()=>el},preventDefault(){},stopPropagation(){}});
    app.clockNow = new Date(2026,8,7,15,0).getTime();
    el.dataset.sourceTime = new Date(2026,8,7,10,21).toISOString();
    app.updateSourceTimes();assert.equal(el.textContent,'Today at 10:21 AM');
    app.clockNow = new Date(2026,8,8,15,0).getTime();
    app.updateSourceTimes();assert.equal(el.textContent,'Yesterday at 10:21 AM');
    app.clockNow = new Date(2026,8,10,15,0).getTime();
    app.updateSourceTimes();assert.equal(el.textContent,'Monday at 10:21 AM');
});


test('Board save sends bounded metadata without HTML or embedded image payloads', async () => {
    const {app}=createReaderApp();
    let sent;
    app.boardModalArticle={link:'https://voz.vn/t/sample.123',title:'Sample',content:'<div>'+ 'x'.repeat(200000)+'</div>',image:'data:image/png;base64,'+'x'.repeat(200000)};
    app.cacheRequest=async (url,options)=>{sent=JSON.parse(options.body);return {boardStates:[sent.article.link],userPreferences:{}}};
    app.loadCacheState=async()=>{};
    await app.assignBoardFolder('cache');
    assert.equal(sent.folder,'cache');assert.equal(sent.article.link,app.boardModalArticle.link);
    assert.ok(JSON.stringify(sent).length < 1000);
    assert.equal(sent.article.content,undefined);assert.equal(sent.article.image,undefined);
    assert.equal(app.boardModalOpen,false);
});

test('Board save explains HTML and oversized responses instead of leaking a JSON parser error', async()=>{
    const {app,context}=createReaderApp();
    context.fetch=async()=>({ok:false,status:413,text:async()=>'<!DOCTYPE html><html>Error</html>'});
    await assert.rejects(app.cacheRequest('/api/board-cache/folder'),/too large/);
    context.fetch=async()=>({ok:false,status:403,text:async()=>'<!DOCTYPE html><html>Blocked</html>'});
    await assert.rejects(app.cacheRequest('/api/board-cache/folder'),/HTTP 403/);
});


test('source times are formatted before HTML is inserted, including reopening old cached markup',()=>{
    const {app,context}=createReaderApp();
    context.DOMParser=new JSDOM('').window.DOMParser;
    app.clockNow=new Date(2026,8,7,18,0).getTime();
    const value=new Date(2026,8,7,15,32).toISOString();
    const raw=`<time data-source-time="${value}" datetime="${value}" data-time-kind="created">${value}</time>`;
    const parsed=new context.DOMParser().parseFromString(app.formatSourceTimeMarkup(raw),'text/html');
    assert.equal(parsed.querySelector('time').textContent,'Today at 3:32 PM');
    assert.equal(parsed.querySelector('time').getAttribute('datetime'),value);
    assert.equal(app.formatSourceTimeMarkup('<p>No timestamp</p>'),'<p>No timestamp</p>');
});

test('cache pause changes immediately and rolls back a failed save',async()=>{
    const {app}=createReaderApp();
    const member={thread_id:'voz.vn:thread:123',url:'https://voz.vn/t/example.123',in_cache:true,active_caching:true};
    app.cacheMembers[member.thread_id]=member;
    let reject;
    app.cacheRequest=()=>new Promise((_,r)=>{reject=r});
    const pending=app.setCacheActive(member.url);
    assert.equal(member.active_caching,false);
    reject(Error('Save failed'));await pending;
    assert.equal(member.active_caching,true);assert.equal(app.cacheNotice,'Save failed');
});

test('resume scrolls to the saved permanent post after its displayed number changes',()=>{
    const {app,context}=createReaderApp();
    const dom=new JSDOM('<main><div class="voz-post" id="voz-post-79" data-post-index="79" data-absolute-post-id="30"></div><div class="voz-post" id="voz-post-81" data-post-index="81" data-absolute-post-id="99"></div></main>');
    context.document=dom.window.document;
    const target=context.document.getElementById('voz-post-79');
    Object.defineProperty(target,'offsetParent',{value:target.parentElement});
    dom.window.HTMLElement.prototype.scrollIntoView=function(){};
    app.overlayArticle={link:'https://voz.vn/t/test.1276630'};
    app.userPreferences.voz_last_read_post_1276630=JSON.stringify({index:'81',absId:'30'});
    app.articleOverlayOpen=true;app.vozInitialThreadLoad=true;app.overlayRequestId='resume-test';
    app.checkVozThreadPosition();
    assert.equal(target.previousElementSibling.id,'voz-inline-notice');
    assert.match(target.previousElementSibling.textContent,/#79/);
    assert.equal(context.document.getElementById('voz-post-81').previousElementSibling,target);
});

test('Board folder click shows pending state, ignores duplicate clicks and closes without a cache refresh',async()=>{
    const {app}=createReaderApp();app.boardModalArticle={link:'https://voz.vn/t/example.123',title:'Example'};app.boardModalOpen=true;
    let finish,calls=0;
    app.cacheRequest=()=>{calls++;return new Promise(r=>finish=r)};
    app.loadCacheState=()=>{throw Error('Save must not wait for another request')};
    const save=app.assignBoardFolder('cache');
    assert.equal(app.boardSavePending,true);assert.equal(app.boardSavingFolder,'cache');assert.equal(app.cacheNotice,'');
    await app.assignBoardFolder('cache');assert.equal(calls,1);
    const member={thread_id:'voz.vn:thread:123',in_cache:true,active_caching:true};
    finish({boardStates:[app.boardModalArticle.link],userPreferences:{},cacheMember:member});await save;
    assert.equal(app.boardModalOpen,false);assert.equal(app.boardSavePending,false);assert.equal(app.cacheMembers[member.thread_id],member);
});

test('failed Board save stays open with an error and permits a retry',async()=>{
    const {app}=createReaderApp();app.boardModalArticle={link:'https://voz.vn/t/example.123'};app.boardModalOpen=true;
    app.cacheRequest=async()=>{throw Error('Request failed')};await app.assignBoardFolder('cache');
    assert.equal(app.boardModalOpen,true);assert.equal(app.boardSavePending,false);assert.equal(app.cacheNotice,'Request failed');
});

test('Board removal and folder selection recognize unread, post, and renamed thread URLs',()=>{
    const {app}=createReaderApp();app.boardStates=['https://voz.vn/t/original.1276725/unread'];
    app.userPreferences.boardFolderMappings={[app.boardStates[0]]:'cache'};
    const article={link:'https://voz.vn/t/renamed.1276725/post-43600000'};
    assert.equal(app.isOnBoard(article),true);assert.equal(app.boardFolderFor(article),'cache');
    app.boardStates=[];assert.equal(app.isOnBoard(article),false);
    assert.equal(app.isOnBoard(null),false);
});

test('Board uses the header selector without a second folder toolbar',()=>{
    const html=readReaderHtml();
    assert.doesNotMatch(html,/class="cache-glass board-tools"|aria-label="Board folders"/);
    assert.match(html,/x-show="isOnBoard\(boardModalArticle\)"/);
    assert.match(html,/class="cache-settings-button"/);
});

test('Board source links jump to VOZ unread without changing reader pagination', () => {
    const { app } = createReaderApp('#board');
    app.selectedFilterType = 'board';
    const base = 'https://voz.vn/t/example.1273480';
    for (const suffix of ['', '/', '/unread', '/page-3#post-123', '/post-123']) {
        const article = { link: base, resolvedLink: base + suffix };
        assert.equal(app.articleSourceUrl(article), base + '/unread');
        assert.equal(app.articleReaderUrl(article), base + suffix);
    }
    assert.equal(app.articleSourceUrl({ link: 'https://example.com/news' }), 'https://example.com/news');
    app.selectedFilterType = 'category';
    assert.equal(app.articleSourceUrl({ link: base + '/page-3' }), base + '/page-3');
    app.boardStates = [base];
    assert.equal(app.articleSourceUrl({ link: base + '/page-3' }), base + '/unread');
});

test('removing a Board thread updates only that thread through the folder endpoint', async () => {
    const { app } = createReaderApp('#board');
    const url = 'https://voz.vn/t/example.123';
    app.boardStates = [url];
    app.userPreferences = { boardFolderMappings: { [url]: 'cache' } };
    const calls = [];
    app.cacheRequest = async (endpoint, options) => {
        calls.push({ endpoint, body: JSON.parse(options.body) });
        return { boardStates: [], userPreferences: { boardFolderMappings: {} }, cacheMember: { thread_id: 'voz.vn:thread:123', in_cache: false } };
    };
    app.saveState = () => {};
    await app.toggleState('boardStates', url + '/unread');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].endpoint, '/api/board-cache/folder');
    assert.equal(calls[0].body.folder, null);
    assert.equal(app.boardStates.length, 0);
    assert.equal(app.cacheMembers['voz.vn:thread:123'].in_cache, false);
});

test('successful Board removal uses one compact request and preserves the loaded list state', async () => {
    const { app, document } = createReaderApp('#board/cache');
    const article = { link: 'https://voz.vn/t/example.123/unread', title: 'Example' };
    const before = { link: 'https://example.com/before' }, after = { link: 'https://example.com/after' };
    app.articles = [before, article, after]; app.boardStates = [article.link];
    app.selectedFilterType = 'board'; app.selectedFilterValue = 'cache';
    app.currentPage = 4; app.hasMore = true; app.sortBy = 'oldest';
    app.boardModalArticle = article; app.boardModalOpen = true;
    const container = { scrollTop: 812 }; document.getElementById = () => container;
    app.$nextTick = callback => callback();
    app.fetchData = () => { throw Error('Removal must not refetch'); };
    let finish, calls = 0;
    app.cacheRequest = (url, options) => {
        calls++;
        assert.equal(JSON.parse(options.body).compact, true);
        assert.equal(options.keepalive, true);
        return new Promise(resolve => { finish = resolve; });
    };
    const removal = app.removeArticleFromBoard();
    assert.equal(app.boardSavePending, true); assert.equal(app.boardSavingFolder, null);
    assert.equal(app.cacheNotice, '');
// Optimistic Board removal hides the row before persistence completes.
assert.equal(app.articles.length, 2);
    await app.removeArticleFromBoard(); assert.equal(calls, 1);
    finish({ thread_id: 'voz.vn:thread:123', url: article.link, folder: null, cacheMember: { thread_id: 'voz.vn:thread:123', in_cache: false } });
    await removal;
    assert.equal(app.articles.length, 2); assert.equal(app.articles[0], before); assert.equal(app.articles[1], after);
    assert.equal(container.scrollTop, 812); assert.equal(app.currentPage, 4); assert.equal(app.hasMore, true);
    assert.equal(app.sortBy, 'oldest'); assert.equal(app.selectedFilterValue, 'cache');
    assert.equal(app.boardStates.length, 0); assert.equal(app.boardModalOpen, false);
});

test('folder moves update only local membership and remove a row only from a mismatched Board folder', async () => {
    const { app } = createReaderApp(); const article = { link: 'https://example.org/a' };
    app.boardStates = [article.link]; app.articles = [article];
    app.userPreferences = { theme: 'light', boardFolderMappings: { [article.link]: 'old', 'https://example.org/b': 'other' } };
    app.selectedFilterType = 'board'; app.selectedFilterValue = '';
    app.applyBoardFolderResult({ thread_id: article.link, url: article.link }, article, 'new');
    assert.equal(app.articles[0], article); assert.equal(app.userPreferences.theme, 'light');
    assert.equal(app.userPreferences.boardFolderMappings['https://example.org/b'], 'other');
    app.selectedFilterValue = 'new';
    app.applyBoardFolderResult({ thread_id: article.link, url: article.link }, article, 'other');
    assert.equal(app.articles.length, 0);
});

test('an older Cache status response cannot refetch the list after a Board mutation', async () => {
    const { app } = createReaderApp(); app.isLoggedIn = true; app.selectedFilterType = 'board';
    let finish; app.cacheRequest = () => new Promise(resolve => { finish = resolve; });
    app.fetchData = () => { throw Error('Stale poll must not refresh the list'); };
    const poll = app.loadCacheState(); app.boardMutationVersion++;
    finish({ members: { other: { in_cache: true } }, rules: [] }); await poll;
    assert.equal(Object.keys(app.cacheMembers).length, 0);
});

test('removing an earlier row preserves surrounding card DOM keys, including duplicate links', () => {
    const { app } = createReaderApp();
    const a = { link: 'https://example.org/a' }, b = { link: 'https://example.org/b' }, duplicate = { ...b };
    const keys = [a, b, duplicate].map((article, index) => app.articleRowKey(article, index));
    assert.equal(app.articleRowKey(b, 0), keys[1]);
    assert.equal(app.articleRowKey(duplicate, 1), keys[2]);
    assert.notEqual(keys[1], keys[2]);
});

test('visible cache status uses last successful sync, including while a later sync is delayed', () => {
    const { app } = createReaderApp(); const article = { link: 'https://voz.vn/t/example.123' };
    app.formatVietnamDateTime = value => value;
    app.cacheMembers = { 'voz.vn:thread:123': { in_cache: true, sync_status: 'incomplete', last_successful_sync_at: '2026-09-08T13:09:04Z' } };
    assert.equal(app.cacheLastSuccessText(article), 'Last cached successfully: 2026-09-08T13:09:04Z');
    app.cacheMembers['voz.vn:thread:123'].last_successful_sync_at = null;
    assert.equal(app.cacheLastSuccessText(article), 'Waiting for first successful cache');
});

test('VOZ resume opens the saved page directly without a blocking post redirect check', async () => {
    const { app, context } = createReaderApp();
    const requested = [];

    context.fetch = async value => {
        requested.push(new URL(value, 'http://localhost'));
        return {
            ok: true,
            json: async () => ({
                url: 'https://voz.vn/t/example.123456/page-4',
                content: 'Saved page'
            })
        };
    };

    for (const method of [
        'releaseArticleReaderSession',
        'hideTooltip',
        'stopArticleSpeech',
        'markAsReadExplicit',
        'setArticleCopyState',
        'prefetchNextAfter',
        'applyOverlayArticleData'
    ]) {
        app[method] = () => {};
    }

    app.cacheMember = () => false;

    app.userPreferences = {
        voz_last_read_post_123456: JSON.stringify({
            index: '82',
            absId: '999999',
            page: 4
        })
    };

    await app.openArticleOverlay(
        { link: 'https://voz.vn/t/example.123456/unread' },
        { updateHistory: false }
    );

    const pageRequests = requested.filter(
        url => url.pathname === '/api/article-content'
    );

    assert.equal(pageRequests.length, 1);
    assert.equal(
        pageRequests[0].searchParams.get('url'),
        'https://voz.vn/t/example.123456/page-4'
    );
    assert.equal(
        pageRequests[0].searchParams.get('resumePage'),
        '4'
    );
    assert.equal(
        pageRequests[0].searchParams.get('threadPage'),
        '1'
    );
});

test('clicking a page already being prefetched shares the request and caches the result', async () => {
    const { app, context } = createReaderApp();
    let finish, calls = 0;
    context.fetch = async value => {
        assert.equal(new URL(value, 'http://localhost').searchParams.get('feedUrl'), 'https://voz.vn/f/kinh-te.17/index.rss');
        calls++; return new Promise(resolve => { finish = resolve; });
    };
    const url = 'https://voz.vn/t/example.123456/page-6706';
    const prefetch = app.fetchThreadPage(url, 'https://voz.vn/f/kinh-te.17/index.rss', true);
    const click = app.fetchThreadPage(url);
    assert.equal(prefetch, click);
    assert.equal(calls, 1);
    finish({ ok: true, json: async () => ({ url, content: 'Page 6706' }) });
    assert.equal((await click).content, 'Page 6706');
    assert.equal((await app.fetchThreadPage(url)).content, 'Page 6706');
    assert.equal(calls, 1);
});

test('failed thread prefetch can be retried and does not poison the cache', async () => {
    const { app, context } = createReaderApp();
    let calls = 0;
    context.fetch = async () => ({ ok: ++calls > 1, json: async () => calls > 1 ? { content: 'Ready' } : { error: 'Temporary failure' } });
    await assert.rejects(app.fetchThreadPage('https://voz.vn/t/example.123456/page-2'), /Temporary failure/);
    assert.equal((await app.fetchThreadPage('https://voz.vn/t/example.123456/page-2')).content, 'Ready');
    assert.equal(calls, 2);
});

test('clicking page three replaces a mismatched browser cache with the requested page', async () => {
    for (const suffix of ['/page-3', '/?page=3']) {
        const { app, context } = createReaderApp();
        const url = 'https://voz.vn/t/example.123456' + suffix;
        app.articleOverlayOpen = true;
        app.overlayArticle = { link: 'https://voz.vn/t/example.123456/page-2' };
        app.articleContentCache = new Map([[url, { content: 'Page two', pagination: { currentPage: 2 } }]]);
        app.stopArticleSpeech = () => {};
        app.applyOverlayArticleData = data => { app.overlayContent = data.content; app.overlayPagination = data.pagination; };
        let calls = 0;
        context.fetch = async value => {
            calls++;
            const request = new URL(value, 'http://localhost');
            assert.equal(request.searchParams.get('url'), url);
            assert.equal(request.searchParams.get('bypassCache'), 'true');
            return { ok: true, json: async () => ({ url, content: 'Page three', pagination: { currentPage: 3 } }) };
        };
        await app.navigateToThreadPage(url);
        assert.equal(calls, 1);
        assert.equal(app.overlayContent, 'Page three');
        assert.equal(app.overlayPagination.currentPage, 3);
        assert.equal(app.overlayError, null);
        assert.equal(app.isLoadingOverlay, false);
        assert.equal((await app.fetchThreadPage(url)).content, 'Page three');
        assert.equal(calls, 1);
    }
});

test('wrong-page responses show an error and remain retryable instead of poisoning read-ahead', async () => {
    const { app, context } = createReaderApp();
    const url = 'https://voz.vn/t/example.123456/page-3';
    app.articleOverlayOpen = true;
    app.overlayArticle = { link: url };
    app.stopArticleSpeech = () => {};
    app.applyOverlayArticleData = () => assert.fail('The wrong page must never be rendered');
    context.fetch = async () => ({ ok: true, json: async () => ({ content: 'Page two', pagination: { currentPage: 2 } }) });
    await app.navigateToThreadPage(url);
    assert.match(app.overlayError, /returned page 2/);
    assert.equal(app.articleContentCache.has(url), false);
    assert.equal(app.isLoadingOverlay, false);
    context.fetch = async () => ({ ok: true, json: async () => ({ content: 'Page three', pagination: { currentPage: 3 } }) });
    assert.equal((await app.fetchThreadPage(url)).content, 'Page three');
});

test('a tail probe cannot invent page two from a request URL or repeated posts', async () => {
    const url = 'https://voz.vn/t/example.123456';
    const content = '<div class="voz-post" data-absolute-post-id="123">Only post</div>';
    for (const pagination of [null, { currentPage: 1 }, { currentPage: 2 }]) {
        const { app } = createReaderApp();
        app.articleOverlayOpen = true;
        app.overlayRequestId = 'single-page';
        app.overlayArticle = { link: url };
        app.overlayContent = content;
        app.overlayPagination = { currentPage: 1, pages: [{ page: 1, url, isCurrent: true }], nextUrl: null };
        const before = JSON.stringify(app.overlayPagination);
        app.fetchThreadPage = async target => {
            assert.equal(target, url + '/page-2', 'new page probes use the source path format');
            return { url: target, content, pagination };
        };
        app.prefetchThreadPages = () => assert.fail('A ghost page must not trigger read-ahead');
        assert.equal(await app.probeVozLiveContinuationFromTail(url), null);
        assert.equal(JSON.stringify(app.overlayPagination), before);
    }
});

test('fresh pagination removes ghost links but preserves independently verified new posts', async () => {
    const { app } = createReaderApp();
    const url = 'https://voz.vn/t/example.123456';
    app.articleOverlayOpen = true;
    app.overlayRequestId = 'current-thread';
    app.overlayArticle = { link: url };
    app.overlayContent = '<div class="voz-post" data-absolute-post-id="123">First post</div>';
    const fresh = { currentPage: 1, pages: [{ page: 1, url, isCurrent: true }], nextUrl: null };
    app.overlayPagination = { ...fresh, pages: [...fresh.pages, { page: 2, url: url + '/page-2' }], nextUrl: url + '/page-2' };
    app.overlayPagination = app.alignVozPaginationForCurrentView(fresh, url, 1, null);
    assert.equal(app.overlayPagination.pages.length, 1);
    assert.equal(app.overlayPagination.nextUrl, null);
    app.fetchThreadPage = async target => ({ url: target, content: '<div class="voz-post" data-absolute-post-id="456">New reply</div>', pagination: { currentPage: 2, pages: [{ page: 2, url: target }], nextUrl: null } });
    app.prefetchThreadPages = () => {};
    assert.ok(await app.probeVozLiveContinuationFromTail(url));
    assert.equal(app.overlayPagination.pages.length, 2);
    assert.ok(app.overlayPagination.nextUrl);
    app.overlayPagination = app.alignVozPaginationForCurrentView(fresh, url, 1, null);
    assert.equal(app.overlayPagination.pages.length, 2, 'a slower current-page refresh keeps a verified continuation');
    app.overlayRequestId = 'another-view';
    app.overlayPagination = app.alignVozPaginationForCurrentView(fresh, url, 1, null);
    assert.equal(app.overlayPagination.pages.length, 1, 'verification is scoped to the active view');
});

test('explicit thread page links take precedence over the saved reading position', async () => {
    const { app, context } = createReaderApp();
    const requests = [];
    context.fetch = async value => { requests.push(new URL(value, 'http://localhost')); return { ok: true, json: async () => ({ content: 'Requested page' }) }; };
    for (const method of ['releaseArticleReaderSession', 'hideTooltip', 'stopArticleSpeech', 'markAsReadExplicit', 'setArticleCopyState', 'prefetchNextAfter', 'applyOverlayArticleData']) app[method] = () => {};
    app.cacheMember = () => false;
    app.userPreferences = { voz_last_read_post_123456: JSON.stringify({ index: '82', absId: '999999', page: 4 }) };
    const url = 'https://voz.vn/t/example.123456/page-6786';
    await app.openArticleOverlay({ link: url }, { updateHistory: false });
    assert.equal(requests.find(r => r.pathname === '/api/article-content').searchParams.get('url'), url);
    assert.equal(app.vozInitialThreadLoad, false);
});

test('exact VOZ routes retain feed metadata', async () => {
    const { app, context } = createReaderApp();
    const base = 'https://voz.vn/t/example.123456';
    const feedUrl = 'https://voz.vn/f/kinh-te-luat.92/index.rss';
    app.articles = [{ link: base, resolvedLink: base, title: 'Stocks', feedUrl }];
    app.userPreferences = { voz_last_read_post_123456: JSON.stringify({ index: '121', absId: '43201120', page: 7 }) };
    const requests = [];
    context.fetch = async value => {
        requests.push(new URL(value, 'http://localhost'));
        return { ok: true, json: async () => ({ content: 'Requested page' }) };
    };
    for (const method of ['releaseArticleReaderSession', 'hideTooltip', 'stopArticleSpeech', 'markAsReadExplicit', 'setArticleCopyState', 'prefetchNextAfter', 'applyOverlayArticleData']) app[method] = () => {};
    app.cacheMember = () => false;
    for (const suffix of ['/page-7177', '/?page=7176', '/post-43880088']) {
        const url = base + suffix;
        requests.length = 0;
        await app.openArticleFromRoute(url);
        const request = requests.find(r => r.pathname === '/api/article-content');
        assert.equal(request.searchParams.get('url'), url);
        assert.equal(request.searchParams.get('feedUrl'), feedUrl);
        assert.equal(app.overlayArticle.title, 'Stocks');
    }
});

const vozThread = 'https://voz.vn/t/example.1306360';
const vozPositionKey = 'voz_last_read_post_1306360';
const vozPage5 = JSON.stringify({ index: '85', absId: '1005', page: 5 });
const vozPage7 = JSON.stringify({ index: '127', absId: '1007', page: 7 });
const forumRoute = url => '#category/Forum?article=' + encodeURIComponent(url);

function createVozReader(t) {
    const reader = createReaderApp();
    const { app, context } = reader;
    app.selectedFilterType = 'category';
    app.selectedFilterValue = 'Forum';
    const storage = new Map();
    context.localStorage.getItem = key => storage.get(key) ?? null;
    context.localStorage.setItem = (key, value) => storage.set(key, value);
    const { window } = new JSDOM('<main id="overlay-scroll-container"></main>');
    t.after(() => window.close());
    context.document = window.document;
    const scroller = window.document.querySelector('main');
    const jumps = [];
    Object.defineProperty(window.HTMLElement.prototype, 'offsetParent', { get() { return this.parentElement; } });
    window.HTMLElement.prototype.scrollIntoView = function () {
        jumps.push((this.id === 'voz-inline-notice' ? this.nextElementSibling : this).dataset.absolutePostId);
    };
    const renderTicks = [];
    app.$nextTick = callback => renderTicks.push(callback);
    const paint = () => {
        scroller.innerHTML = app.overlayContent || '';
        for (const callback of renderTicks.splice(0)) callback();
    };
    for (const method of ['releaseArticleReaderSession', 'hideTooltip', 'stopArticleSpeech', 'markAsReadExplicit',
        'recordRecentlyRead', 'prepareArticleSpeech', 'prefetchNextAfter', 'checkVozNewPostsInBackground']) app[method] = () => {};
    const requests = [];
    const response = async value => {
        const request = new URL(value, 'http://localhost');
        if (request.pathname !== '/api/article-content') return { ok: false };
        const target = request.searchParams.get('url');
        requests.push(target);
        const url = target.replace(/\/post-(?:1005|1007)$/, '/page-5');
        return { ok: true, json: async () => ({
            url,
            pagination: { currentPage: app.vozThreadPageNumberFromUrl(url) || 1 },
            content: '<div class="voz-post" id="voz-post-85" data-post-index="85" data-absolute-post-id="1005"></div>'
                + '<div class="voz-post" id="voz-post-126" data-post-index="126" data-absolute-post-id="1007"></div>'
        }) };
    };
    context.fetch = response;
    return { ...reader, requests, response, storage, jumps, scroller, paint };
}

test('VOZ chooses the furthest local or shared cursor and uses shared on ties', t => {
    const { app, storage } = createVozReader(t);
    const localLaterId = JSON.stringify({ index: '84', absId: '1007', page: 5 });
    const sharedLaterId = JSON.stringify({ index: '83', absId: '1008', page: 5 });
    const tiedId = JSON.stringify({ index: '120', absId: '1007', page: 6 });
    const noId = JSON.stringify({ index: '127', page: 7 });
    const laterPage = JSON.stringify({ index: '127', page: 8 });
    for (const [local, shared, winner] of [
        [vozPage5, vozPage7, vozPage7],
        [localLaterId, vozPage5, localLaterId],
        [vozPage7, sharedLaterId, sharedLaterId],
        [vozPage7, tiedId, tiedId],
        [vozPage7, JSON.stringify({ index: '126', page: 7 }), vozPage7],
        [vozPage7, noId, noId],
        [noId, laterPage, laterPage],
        ['43201120', noId, noId],
        [JSON.stringify({ index: '43201120', absId: '43201120', page: 2160056 }), noId, noId],
        ['{broken', vozPage7, vozPage7],
        [vozPage7, '[broken', vozPage7]
    ]) {
        storage.set(vozPositionKey, local);
        app.userPreferences[vozPositionKey] = shared;
        assert.equal(app.vozReadingPositionRaw(vozPositionKey), winner);
        assert.equal(storage.get(vozPositionKey), winner);
    }
});

for (const [label, suffix, saved, expected, jump] of [
    ['earlier route opens the saved page', '/page-5', vozPage7, '/page-7', '1007'],
    ['same-page query route jumps to the saved post', '/?page=7', vozPage7, '/?page=7', '1007'],
    ['later route honours its page', '/page-8', vozPage7, '/page-8', null],
    ['route with no usable cursor honours its page', '/page-5', '{broken', '/page-5', null],
    ['permanent post route jumps to its own post', '/post-1005', vozPage7, '/page-5', '1005'],
    ['unknown saved page resolves by permanent post', '/page-4', '{"index":"1007","absId":"1007"}', '/page-5', '1007']
]) {
    test('VOZ ' + label, async t => {
        const { app, context, location, historyCalls, requests, jumps, scroller, paint } = createVozReader(t);
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const requested = vozThread + suffix;
        location.hash = forumRoute(requested);
        app.userPreferences[vozPositionKey] = saved;
        if (suffix === '/post-1005') app.userStatesSyncPromise = new Promise(() => {});
        await app.handleHashChange();
        assert.deepEqual(requests, [suffix === '/page-4' ? vozThread + '/post-1007' : suffix.startsWith('/post-')
            ? requested : vozThread + expected]);
        if (jump) {
            assert.equal(app.vozResumePending, true);
            scroller.innerHTML = app.overlayContent;
            context.performance.now = () => 1000;
            app.syncUserPreferenceDebounced = () => assert.fail('Must not save while the jump is pending');
            app.trackVozThreadScroll({ target: scroller });
        }
        paint();
        assert.deepEqual(jumps, jump ? [jump] : []);
        t.mock.timers.tick(50);
        assert.equal(app.vozResumePending, false);
        assert.equal(location.hash, forumRoute(vozThread + expected));
        assert.deepEqual(historyCalls.map(call => call.method), suffix === expected ? [] : ['replace']);
    });
}

test('a permanent post redirect behind the requested VOZ page falls back to the route', async t => {
    const { app, location, historyCalls, requests, jumps, paint } = createVozReader(t);
    const requested = vozThread + '/page-6';
    location.hash = forumRoute(requested);
    app.userPreferences[vozPositionKey] = '{"index":"1007","absId":"1007","page":51}';
    await app.handleHashChange();
    paint();
    assert.deepEqual(requests, [vozThread + '/post-1007', requested]);
    assert.deepEqual(jumps, []);
    assert.equal(app.vozResumePending, false);
    assert.equal(location.hash, forumRoute(requested));
    assert.deepEqual(historyCalls, []);
});

test('a failed VOZ resume clears the pending jump', async t => {
    const { app, context, location } = createVozReader(t);
    location.hash = forumRoute(vozThread + '/page-5');
    app.userPreferences[vozPositionKey] = vozPage7;
    context.fetch = async () => ({ ok: false, json: async () => ({ error: 'Unavailable' }) });
    await app.handleHashChange();
    assert.equal(app.isLoadingOverlay, false);
    assert.equal(app.overlayError, 'Unavailable');
    assert.equal(app.vozResumePending, false);
});

test('same-thread VOZ route events honour the page and restore the previous overlay', async t => {
    const { app, location, requests, jumps, paint } = createVozReader(t);
    const current = vozThread + '/page-7';
    location.hash = forumRoute(current);
    await app.handleHashChange();
    paint();
    app.userPreferences[vozPositionKey] = vozPage7;
    app.userStatesSyncPromise = new Promise(() => {});
    const earlier = vozThread.replace('example.', 'renamed.') + '/page-5';
    location.hash = forumRoute(earlier);
    const earlierOpen = app.handleHashChange();
    assert.deepEqual(requests, [current, earlier]);
    await earlierOpen;
    await app.handleHashChange();
    paint();
    assert.deepEqual(requests, [current, earlier]);
    assert.deepEqual(jumps, []);
    assert.equal(location.hash, forumRoute(earlier));
    location.hash = forumRoute(current);
    await app.handleHashChange();
    assert.deepEqual(requests, [current, earlier]);
    assert.equal(app.overlayArticle.resolvedLink, current);
    assert.equal(app.vozResumePending, false);
});

test('VOZ route shows loading and uses a newer shared cursor from an in-flight sync', async t => {
    const { app, context, location, requests, storage, jumps, paint, response } = createVozReader(t);
    app.isLoggedIn = true;
    const { promise: statesStarted, resolve: startStates } = Promise.withResolvers();
    const { promise: states, resolve: deliverStates } = Promise.withResolvers();
    context.fetch = value => {
        if (value !== '/api/user-states') return response(value);
        startStates();
        return states;
    };
    storage.set(vozPositionKey, vozPage5);
    location.hash = forumRoute(vozThread + '/page-5');
    const sync = app.syncUserStatesInBackground();
    const open = app.handleHashChange();
    assert.equal(app.articleOverlayOpen, true);
    assert.equal(app.isLoadingOverlay, true);
    assert.deepEqual(requests, []);
    // A new scroll write arrives after the sync has started flushing.
    app.pendingPreferences[vozPositionKey] = vozPage5;
    await statesStarted;
    deliverStates({ ok: true, json: async () => ({ userPreferences: { [vozPositionKey]: vozPage7 } }) });
    await Promise.all([open, sync]);
    paint();
    assert.deepEqual(requests, [vozThread + '/page-7']);
    assert.deepEqual(jumps, ['1007']);
    assert.equal(app.pendingPreferences[vozPositionKey], vozPage5);
    assert.equal(app.userStatesSyncPromise, null);
});

test('VOZ card stops waiting after 500 ms and keeps the chosen jump through a late sync', async t => {
    const { app, context, requests, storage, jumps, paint, response, historyCalls } = createVozReader(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let finishSync, finishArticle;
    const { promise: articleStarted, resolve: startArticle } = Promise.withResolvers();
    app.userStatesSyncPromise = new Promise(resolve => { finishSync = resolve; });
    storage.set(vozPositionKey, vozPage5);
    context.fetch = value => {
        if (new URL(value, 'http://localhost').pathname !== '/api/article-content') return response(value);
        startArticle();
        return new Promise(resolve => { finishArticle = () => resolve(response(value)); });
    };
    const open = app.openArticleOverlay({ link: vozThread + '/unread' });
    t.mock.timers.tick(499);
    await Promise.resolve();
    assert.equal(finishArticle, undefined);
    t.mock.timers.tick(1);
    await articleStarted;
    app.userPreferences[vozPositionKey] = vozPage7;
    finishSync();
    finishArticle();
    await open;
    paint();
    assert.deepEqual(requests, [vozThread + '/page-5']);
    assert.deepEqual(jumps, ['1005']);
    assert.deepEqual(historyCalls.map(call => call.method), ['push', 'replace']);
});

test('VOZ ignores a failed sync and keeps pending progress when storage is unavailable', async t => {
    const { app, context, requests, jumps, paint } = createVozReader(t);
    let failSync;
    app.userStatesSyncPromise = new Promise((_, reject) => { failSync = reject; });
    context.localStorage.getItem = () => { throw new Error('Storage unavailable'); };
    app.userPreferences[vozPositionKey] = vozPage5;
    app.pendingPreferences[vozPositionKey] = vozPage7;
    const open = app.openArticleOverlay({ link: vozThread + '/unread' });
    failSync(new Error('Sync failed'));
    await open;
    paint();
    assert.deepEqual(requests, [vozThread + '/page-7']);
    assert.deepEqual(jumps, ['1007']);
    assert.equal(app.pendingPreferences[vozPositionKey], vozPage7);
});

test('superseded and closed VOZ opens do not fetch, render, or add history after a sync', async t => {
    for (const close of [false, true]) {
        const { app, requests, historyCalls, jumps, paint } = createVozReader(t);
        let finishSync;
        app.userStatesSyncPromise = new Promise(resolve => { finishSync = resolve; });
        app.userPreferences[vozPositionKey] = vozPage7;
        const open = app.openArticleOverlay({ link: vozThread + '/unread' });
        const exact = vozThread + '/page-8';
        if (close) app.closeArticleOverlay();
        else await app.openArticleOverlay({ link: exact }, { stack: true });
        finishSync();
        await open;
        paint();
        assert.deepEqual(requests, close ? [] : [exact]);
        assert.deepEqual(historyCalls.map(call => call.method), close ? [] : ['push']);
        assert.deepEqual(jumps, []);
        assert.equal(app.articleOverlayStack.length, 0);
        assert.equal(app.vozResumePending, false);
        assert.equal(app.articleOverlayOpen, !close);
    }
});

test('old saved VOZ post IDs without a page resume through the permanent post link', async () => {
    const { app, context } = createReaderApp();
    const base = 'https://voz.vn/t/example.123456';
    const requests = [];
    context.fetch = async value => { requests.push(new URL(value, 'http://localhost')); return { ok: true, json: async () => ({ content: 'Saved post' }) }; };
    for (const method of ['releaseArticleReaderSession', 'hideTooltip', 'stopArticleSpeech', 'markAsReadExplicit', 'setArticleCopyState', 'prefetchNextAfter', 'applyOverlayArticleData']) app[method] = () => {};
    app.cacheMember = () => false;
    app.userPreferences = { voz_last_read_post_123456: JSON.stringify({ index: '43201120', absId: '43201120' }) };
    await app.openArticleOverlay({ link: base }, { updateHistory: false });
    assert.equal(requests.find(r => r.pathname === '/api/article-content').searchParams.get('url'), base + '/post-43201120');
});

test('thread cards repair an iPhone legacy post ID using the shared saved page', async () => {
    const { app, context } = createReaderApp();
    const key = 'voz_last_read_post_1188208';
    const storage = new Map([[key, '43201120']]);
    context.localStorage.getItem = name => storage.get(name) || null;
    context.localStorage.setItem = (name, value) => storage.set(name, value);
    app.userPreferences = { [key]: JSON.stringify({ index: '43880088', absId: '43880088', page: 7177 }) };
    const requests = [];
    context.fetch = async value => { requests.push(new URL(value, 'http://localhost')); return { ok: true, json: async () => ({ content: 'Saved page' }) }; };
    for (const method of ['releaseArticleReaderSession', 'hideTooltip', 'stopArticleSpeech', 'markAsReadExplicit', 'setArticleCopyState', 'prefetchNextAfter', 'applyOverlayArticleData']) app[method] = () => {};
    app.cacheMember = () => false;
    await app.openArticleOverlay({ link: 'https://voz.vn/t/example.1188208/unread' }, { updateHistory: false });
    assert.equal(requests.find(r => r.pathname === '/api/article-content').searchParams.get('url'), 'https://voz.vn/t/example.1188208/page-7177');
    assert.equal(JSON.parse(storage.get(key)).page, 7177);
    assert.equal(JSON.parse(storage.get(key)).absId, '43880088');
    assert.equal(JSON.parse(storage.get(key)).index, '143521');
});

test('corrupt derived pages resume by permanent post while valid device positions stay local', () => {
    const { app, context } = createReaderApp();
    const key = 'voz_last_read_post_1188208';
    const storage = new Map([[key, JSON.stringify({ index: '43201120', absId: '43201120', page: 2160056 })]]);
    context.localStorage.getItem = name => storage.get(name) || null;
    context.localStorage.setItem = (name, value) => storage.set(name, value);
    const repaired = JSON.parse(app.vozReadingPositionRaw(key));
    assert.equal(repaired.page, undefined);
    assert.equal(repaired.absId, '43201120');
    const valid = JSON.stringify({ index: '143549', absId: '43885000', page: 7178 });
    storage.set(key, valid);
    app.userPreferences = { [key]: JSON.stringify({ index: '143521', absId: '43880088', page: 7177 }) };
    assert.equal(app.vozReadingPositionRaw(key), valid);
});

test('thread read-ahead fetches just the next two pages independently of the article queue', async () => {
    const { app, context } = createReaderApp();
    const urls = [];
    app.articleOverlayOpen = true;
    app.overlayRequestId = 'current';
    app.isProcessingPrefetch = true;
    app.prefetchQueue = [{ link: 'https://unrelated.example/article' }];
    context.fetch = async value => {
        const url = new URL(value, 'http://localhost').searchParams.get('url');
        urls.push(url);
        const page = Number(url.match(/page-(\d+)/)[1]);
        return { ok: true, json: async () => ({ url, content: 'Page ' + page, pagination: { nextUrl: url.replace(/page-\d+/, 'page-' + (page + 1)) } }) };
    };
    await app.prefetchThreadPages({ nextUrl: 'https://voz.vn/t/example.123456/page-6706' });
    assert.deepEqual(urls, ['https://voz.vn/t/example.123456/page-6706', 'https://voz.vn/t/example.123456/page-6707']);
    assert.equal(app.prefetchQueue.length, 1);
});

test('resume opens the saved page directly and reuses its cached page', async () => {
    for (const cached of [false, true]) {
        const { app, context } = createReaderApp();
        const requests = [];
        const pageUrl = 'https://voz.vn/t/example.123456/page-4000';
        const data = { url: pageUrl, content: '<div class="voz-post" data-absolute-post-id="999999">Saved reply</div>' };
        context.fetch = async value => { requests.push(value); return { ok: true, json: async () => data }; };
        for (const method of ['releaseArticleReaderSession', 'hideTooltip', 'stopArticleSpeech', 'markAsReadExplicit', 'setArticleCopyState', 'prefetchNextAfter']) app[method] = () => {};
        let applied;
        app.applyOverlayArticleData = value => { applied = value; };
        app.cacheMember = () => false;
        app.userPreferences = { voz_last_read_post_123456: JSON.stringify({ index: '79982', absId: '999999', page: 4000 }) };
        if (cached) app.articleContentCache = new Map([[pageUrl, data]]);
        await app.openArticleOverlay({ link: 'https://voz.vn/t/example.123456/unread' }, { updateHistory: false });
        assert.equal(applied.content, data.content);

        // Only reader-content requests matter here. openArticleOverlay()
        // may also persist recently-read state through a separate fetch.
        const articleRequests = requests.filter(value =>
            new URL(value, 'http://localhost').pathname === '/api/article-content'
        );

        assert.equal(articleRequests.length, cached ? 0 : 1);

        if (!cached) {
            assert.equal(
                new URL(articleRequests[0], 'http://localhost').searchParams.get('url'),
                pageUrl
            );
        }

        assert.equal(app.vozInitialThreadLoad, true);
    }
});
