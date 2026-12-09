import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import { createArticleParser } from '../src/articles/parser.js';
import { postIframePolicy } from '../src/articles/post-iframe-policy.js';
import { sanitizePostMarkup } from '../src/articles/post-markup-sanitizer.js';
import { cleanVozCachedContent } from '../src/sources/voz-cached-content.js';
import { normalizeEmbedPopupSandboxes } from '../src/articles/embed-popup-sandboxes.js';

const originalSandbox = 'allow-scripts allow-same-origin allow-popups allow-presentation';
const popupSandbox = originalSandbox + ' allow-popups-to-escape-sandbox';
const video = 'https://www.youtube.com/embed/AQ7-f2epAz8?wmode=opaque&enablejsapi=1&start=898';

for (const host of ['www.youtube.com', 'youtube.com', 'www.youtube-nocookie.com']) {
    test(`fresh and cached ${host} players open unrestricted watch tabs`, () => {
        const src = video.replace('www.youtube.com', host);
        const input = `<div class="voz-post" data-absolute-post-id="44262757"><iframe src="${src}" sandbox="${originalSandbox}" srcdoc="unsafe" allowfullscreen="true"></iframe></div>`;
        assert.deepEqual(postIframePolicy(src), { isYoutube: true, escapesPopups: true, sandbox: popupSandbox });
        for (const result of [sanitizePostMarkup(input), cleanVozCachedContent(input)]) {
            const $ = load(result);
            assert.equal($('iframe').attr('sandbox'), popupSandbox);
            assert.equal($('iframe').attr('src'), src);
            assert.equal($('iframe').attr('srcdoc'), undefined);
            assert.equal($('iframe').attr('allowfullscreen'), 'true');
            assert.equal($('[data-absolute-post-id="44262757"]').length, 1);
            assert.equal(normalizeEmbedPopupSandboxes(result), result, 'migration is idempotent');
        }
    });
}

for (const src of [
    'https://www.instagram.com/p/Example_1/embed/captioned/',
    'https://instagram.com/reel/Example_2/embed/',
    'https://www.tiktok.com/player/v1/123456789',
    'https://www.facebook.com/plugins/video.php',
    'https://platform.twitter.com/embed/Tweet.html?id=123456789',
    'https://embed.reddit.com/r/example/comments/abc123/post/?embed=true',
    'https://www.redditmedia.com/mediaembed/abc123'
]) {
    test(`fresh and cached ${new URL(src).hostname} embeds allow popup escape`, () => {
        const markup = `<iframe src="${src}" sandbox="allow-scripts allow-popups allow-same-origin" srcdoc="unsafe" loading="lazy"></iframe>`;
        assert.deepEqual(postIframePolicy(src), { isYoutube: false, escapesPopups: true, sandbox: popupSandbox });
        for (const result of [sanitizePostMarkup(markup), cleanVozCachedContent(markup)]) {
            const frame = load(result)('iframe');
            assert.equal(frame.attr('sandbox'), popupSandbox);
            assert.equal(frame.attr('src'), src);
            assert.equal(frame.attr('srcdoc'), undefined);
            assert.equal(frame.attr('loading'), 'lazy');
            assert.equal(normalizeEmbedPopupSandboxes(result), result, 'migration is idempotent');
        }
    });
}

test('article parsing updates an existing Instagram iframe sandbox', async () => {
    const src = 'https://www.instagram.com/p/Example_1/embed/captioned/';
    const paragraph = 'Article text introducing the embedded image. '.repeat(12);
    const html = `<article><p>${paragraph}</p><iframe src="${src}" sandbox="${originalSandbox}" srcdoc="unsafe"></iframe></article>`;
    const parser = createArticleParser({ updateArticleFetchProgress() {}, recordArticleFetchOutcome() {} });
    const result = await parser.parseArticleHtmlContent(html, 'https://publisher.example/article', 'direct');
    const frame = load(result.content)('iframe');
    assert.equal(frame.attr('src'), src);
    assert.equal(frame.attr('sandbox'), popupSandbox);
    assert.equal(frame.attr('srcdoc'), undefined);
});

test('popup escape stays limited to the approved HTTPS hosts', () => {
    const providers = ['player.vimeo.com', 'player.bilibili.com', 'www.dailymotion.com'];
    for (const host of providers) {
        const src = `https://${host}/embed/test`;
        const markup = `<iframe src="${src}" sandbox="allow-top-navigation allow-popups-to-escape-sandbox"></iframe>`;
        assert.deepEqual(postIframePolicy(src), { isYoutube: false, escapesPopups: false, sandbox: originalSandbox });
        assert.equal(load(sanitizePostMarkup(markup))('iframe').attr('sandbox'), originalSandbox);
        assert.equal(normalizeEmbedPopupSandboxes(markup), markup);
    }
    for (const src of [
        'https://youtube.com.evil.test/embed/test',
        'https://notyoutube.com/embed/test',
        'http://www.youtube.com/embed/test',
        'https://www.instagram.com.evil.test/p/example/embed/',
        'https://notinstagram.com/p/example/embed/',
        'http://www.instagram.com/p/example/embed/',
        'https://twitter.com/embed/test',
        'javascript:alert(1)'
    ]) {
        const markup = `<iframe src="${src}"></iframe>`;
        assert.equal(postIframePolicy(src), null);
        assert.equal(load(sanitizePostMarkup(markup))('iframe').length, 0);
        assert.equal(normalizeEmbedPopupSandboxes(markup), markup);
    }
});

test('cached post numbering and playback settings survive the YouTube migration', () => {
    const markup = `<div class="voz-post" id="voz-post-44262757" data-post-index="44262757" data-absolute-post-id="44262757"><a class="voz-post-index">#44262757</a><iframe src="${video}" sandbox="${originalSandbox}" style="aspect-ratio:560/315" loading="lazy"></iframe></div>`;
    const result = cleanVozCachedContent(markup, { pagination: { currentPage: 2 } });
    const $ = load(result);
    assert.equal($('.voz-post').attr('data-post-index'), '21');
    assert.equal($('.voz-post-index').text(), '#21');
    assert.equal($('iframe').attr('src'), video);
    assert.equal($('iframe').attr('style'), 'aspect-ratio:560/315');
    assert.equal($('iframe').attr('loading'), 'lazy');
    assert.equal($('iframe').attr('sandbox'), popupSandbox);
    assert.equal(cleanVozCachedContent(result, { pagination: { currentPage: 2 } }), result);
});
