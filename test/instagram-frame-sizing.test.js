import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const source = readFileSync(new URL('../public/js/article/instagram-frame-sizing.js', import.meta.url), 'utf8');
const instagram = 'https://www.instagram.com';
const cachedFrameSrc = `${instagram}/p/Example_1/embed/captioned/`;

function fixture(t, urls = [cachedFrameSrc]) {
    const dom = new JSDOM(urls.map(src => `<iframe src="${src}" style="height: 600px !important;"></iframe>`).join(''), {
        url: 'https://reader.example/', runScripts: 'outside-only'
    });
    t.after(() => dom.window.close());
    const view = dom.window;
    view.eval(source + '\nwindow.installSizing = ReaderInstagramFrameSizing.install; window.installSizing(window);');
    const frames = [...view.document.querySelectorAll('iframe')];
    const send = (height, overrides = {}) => view.dispatchEvent(new view.MessageEvent('message', {
        origin: instagram,
        source: frames[0].contentWindow,
        data: { type: 'MEASURE', details: { height } },
        ...overrides
    }));
    return { view, frames, send };
}

test('Instagram measurements override the cached fallback and follow later size changes', t => {
    const { frames: [frame], send } = fixture(t);
    send(null, { data: '{"type":"MEASURE","details":{"height":1340.5}}' });
    assert.equal(frame.style.height, '1341px');
    assert.equal(frame.style.getPropertyPriority('height'), 'important');
    send(540);
    assert.equal(frame.style.height, '540px');
});

test('Instagram Reel and TV measurements resize only the sending frame', t => {
    const bareOrigin = 'https://instagram.com';
    const { frames: [reel, tv], send } = fixture(t, [
        `${bareOrigin}/reel/Example-2/embed/?test=1`, `${instagram}/tv/Example_3/embed`
    ]);
    send(900, { origin: bareOrigin });
    assert.equal(reel.style.height, '900px');
    assert.equal(tv.style.height, '600px');
    send(1100, { source: tv.contentWindow });
    assert.equal(tv.style.height, '1100px');
    assert.equal(reel.style.height, '900px');
});

test('Instagram sizing ignores invalid messages and heights', t => {
    const { frames: [frame], send } = fixture(t);
    for (const height of [null, '800', -1, 0, NaN, Infinity, 100000, 100001]) send(height);
    for (const data of ['{', 'null', null, { type: 'MOUNTED', details: { height: 800 } }, { type: 'MEASURE' }]) {
        send(800, { data });
    }
    assert.equal(frame.style.height, '600px');
});

test('Instagram sizing requires an allowed origin and a current Instagram embed frame', t => {
    const { view, frames: [frame, otherHost, nonEmbed], send } = fixture(t, [
        cachedFrameSrc, 'https://www.instagram.com.example/p/Example_1/embed/', `${instagram}/p/Example_1/`
    ]);
    send(800, { origin: 'https://www.instagram.com.example' });
    send(800, { origin: 'http://www.instagram.com' });
    send(800, { source: view });
    send(800, { source: null });
    send(800, { source: otherHost.contentWindow });
    send(800, { source: nonEmbed.contentWindow });
    const removedSource = frame.contentWindow;
    frame.remove();
    send(800, { source: removedSource });
    for (const iframe of [frame, otherHost, nonEmbed]) assert.equal(iframe.style.height, '600px');
});

test('installing Instagram sizing more than once keeps one message listener', t => {
    const { view, frames: [frame], send } = fixture(t);
    const setProperty = t.mock.method(frame.style, 'setProperty');
    view.installSizing(view);
    view.installSizing(view);
    send(800);
    assert.equal(setProperty.mock.callCount(), 1);
});
