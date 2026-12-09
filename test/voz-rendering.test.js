import { readReaderClientSource, readReaderHtml } from './helpers/reader-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { load } from 'cheerio';
import { normalizeArticleMediaMarkup } from '../article-media.js';
import { createArticleParser } from '../src/articles/parser.js';
import { postIframePolicy } from '../src/articles/post-iframe-policy.js';
import {
    preserveVozImageDisplayWidth,
    renderVozRedditEmbed,
    renderVozTwitterEmbed,
    transformVozRedditEmbeds
} from '../src/sources/VozSource.js';
import VozSource from '../src/sources/VozSource.js';

test('VOZ image display width survives article media sanitization', () => {
    const forumImage = `<img src="data:image/svg+xml,%3Csvg width='500' height='500'%3E" data-src="https://i.imgur.com/example.png" class="bbImage lazyload" style="width: 100px" width="500" height="500">`;
    const preserved = preserveVozImageDisplayWidth(forumImage);
    const normalized = normalizeArticleMediaMarkup(preserved, 'https://voz.vn/t/example.1/');

    assert.match(preserved, /width="100"/);
    assert.doesNotMatch(preserved, /width="500"/);
    assert.match(preserved, /%3Csvg width='500' height='500'%3E/);
    assert.match(normalized, /width="100"/);
    assert.match(normalized, /height="500"/);
    assert.doesNotMatch(normalized, /style=/);
});

test('VOZ image width preservation ignores unsafe or non-pixel CSS widths', () => {
    const percentWidth = '<img src="https://example.com/a.png" style="width: 100%" width="500">';
    const excessiveWidth = '<img src="https://example.com/b.png" style="width: 99999px" width="500">';

    assert.equal(preserveVozImageDisplayWidth(percentWidth), percentWidth);
    assert.equal(preserveVozImageDisplayWidth(excessiveWidth), excessiveWidth);
});

test('VOZ X embeds use a self-sizing hook without a fixed 500px viewport', () => {
    const embed = renderVozTwitterEmbed('2092654567695736889');

    assert.match(embed, /class="voz-twitter-embed"/);
    assert.match(embed, /data-tweet-id="2092654567695736889"/);
    assert.match(embed, /scrolling="no"/);
    const frame = load(embed)('iframe');
    assert.equal(frame.attr('sandbox'), postIframePolicy(frame.attr('src')).sandbox);
    assert.doesNotMatch(embed, /height:\s*500px/);
    assert.equal(renderVozTwitterEmbed('not-a-tweet-id'), '');
});

test('VOZ Instagram embeds retain their sizing hook, fallback height and sandbox through article parsing', async () => {
    const html = `<article class="message message--post" data-content="post-123" data-author="Author">
        <div class="bbWrapper"><div data-media-site-id="instagram" data-media-key="Example_1">
            <blockquote class="instagram-media">Instagram post</blockquote>
        </div></div></article>`;
    const parser = createArticleParser({ updateArticleFetchProgress() {}, recordArticleFetchOutcome() {} });
    const result = await parser.parseArticleHtmlContent(html, 'https://voz.vn/t/example.1/', 'direct');
    const $ = load(result.content);
    const frame = $('.voz-post-body iframe.voz-instagram-embed');

    assert.equal(frame.length, 1);
    assert.equal(frame.attr('src'), 'https://www.instagram.com/p/Example_1/embed/captioned/');
    assert.match(frame.attr('style'), /height:\s*600px\s*!important/);
    assert.match(frame.attr('sandbox'), /\ballow-scripts\b/);
    assert.match(frame.attr('sandbox'), /\ballow-same-origin\b/);
    assert.match(frame.attr('sandbox'), /\ballow-popups-to-escape-sandbox\b/);
});

test('VOZ Reddit oEmbeds become bounded official embeds with a compact fallback', () => {
    const embed = renderVozRedditEmbed('vozforums/comments/1w29ak0/t');

    assert.match(embed, /class="voz-reddit-embed"/);
    assert.match(embed, /src="https:\/\/embed\.reddit\.com\/r\/vozforums\/comments\/1w29ak0\/t\//);
    assert.match(embed, /href="https:\/\/www\.reddit\.com\/r\/vozforums\/comments\/1w29ak0\/t\//);
    assert.match(embed, /scrolling="no"/);
    assert.doesNotMatch(embed, /<svg\b/i);
    assert.equal(renderVozRedditEmbed('javascript:alert(1)'), '');
});

test('cached XenForo Reddit blocks are upgraded without retaining the giant logo', () => {
    const raw = `<div class="bbOembed bbMediaJustifier" data-provider="reddit" data-media-key="vozforums/comments/1w29ak0/t" data-media-site-id="reddit"><a href="https://www.reddit.com/r/vozforums/comments/1w29ak0/t"><i><svg viewBox="0 0 512 512"><path d="logo"></path></svg></i>Reddit</a></div>`;
    const transformed = transformVozRedditEmbeds(raw);

    assert.match(transformed, /class="voz-reddit-embed"/);
    assert.match(transformed, /data-reddit-post-id="1w29ak0"/);
    assert.doesNotMatch(transformed, /<svg\b|bbOembed|logo/i);
});

test('article reader hydrates X embeds and contains horizontal gestures', () => {
    const script = readReaderClientSource();
    const html = readReaderHtml();

    assert.match(script, /hydrateTwitterEmbeds\(root = document\)[\s\S]*twttr\.widgets\.createTweet/);
    assert.match(script, /tweetFrame\.setAttribute\('scrolling', 'no'\)/);
    assert.match(html, /#overlay-scroll-container\s*\{[^}]*overflow-x:\s*hidden;[^}]*overscroll-behavior-x:\s*none;[^}]*touch-action:\s*pan-y pinch-zoom;/);
    assert.doesNotMatch(html, /\.article-rendered-content\s*\{[^}]*overflow-x:\s*(?:clip|hidden);/);
    assert.match(html, /\.voz-reddit-embed__frame\s*\{[^}]*height:\s*760px\s*!important;/);
});

test('VOZ rejects a one-post proxy fragment when the thread has a following page', () => {
    const source = new VozSource();
    const onePost = '<div class="voz-post" data-post-index="121">Only the first post was returned.</div>';

    assert.equal(source.isUsableArticleResult({
        content: onePost,
        pagination: { currentPage: 7, nextUrl: 'https://voz.vn/t/example.1/page-8' }
    }), false);
    assert.equal(source.isUsableArticleResult({
        content: onePost,
        pagination: { currentPage: 9, nextUrl: null }
    }), true);
});
