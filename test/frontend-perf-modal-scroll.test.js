import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('reader overlay does not run a full-viewport backdrop blur under the scrolling panel', () => {
    const overlay = read('public/components/article/overlay.html');
    const backdrop = overlay.match(/<div x-show="articleOverlayOpen"[^>]*class="article-overlay-backdrop[\s\S]*?<\/div>/)[0];
    assert.doesNotMatch(backdrop, /backdrop-blur/);
    // The blur now lives on two gutter strips that never sit under the panel.
    assert.match(overlay, /article-overlay-blur-strip/);
    const layout = read('public/styles/layout.css');
    assert.match(layout, /\.article-overlay-blur-strip\s*\{\s*display:\s*none;/);
    assert.match(layout, /width:\s*calc\(\(100% - min\(90%, 860px\)\) \/ 2\)/);
    assert.match(layout, /\.article-overlay-blur-strip\[data-side="left"\]/);
});

test('modal header and glass themes keep a single filter pass over the panel area', () => {
    assert.doesNotMatch(read('public/components/article/overlay-header.html'), /backdrop-blur-2xl/);
    const glass = read('public/styles/themes/surfaces.css');
    assert.doesNotMatch(glass, /\.theme-glass \.article-overlay-backdrop \{[^}]*blur\(12px\)/);
    assert.doesNotMatch(glass, /\.theme-glass \.article-overlay-panel \{[^}]*blur\(/);
    assert.match(read('public/styles/themes/light-surfaces.css'), /\.theme-glass-light \.article-overlay-blur-strip \{\s*display: none !important;/);
});

test('full-screen modals contain no backdrop-filter, so Chrome cannot drop them for a frame while scrolling', () => {
    const layout = read('public/styles/layout.css');
    const rule = layout.match(/\.article-overlay-root:not\(#nested-glass\),[\s\S]*?\}/);
    assert.ok(rule, 'modal backdrop-filter reset is missing');
    for (const selector of ['.article-overlay-root *:not(#nested-glass)', '.ai-status-overlay:not(#nested-glass)', '.ai-status-overlay *:not(#nested-glass)']) {
        assert.ok(rule[0].includes(selector), selector);
    }
    assert.match(rule[0], /backdrop-filter: none !important/);
    assert.match(layout, /\.article-overlay-blur-strip:not\(#nested-glass\)\s*\{\s*display: none !important;/);
    // Theme scrims must not re-add a blur that the reset would silently hide.
    const aiStatus = read('public/styles/components/ai-status.css');
    assert.doesNotMatch(aiStatus, /\.ai-status-overlay \{[^}]*backdrop-filter: blur/);
    assert.doesNotMatch(read('public/components/modals/ai-status.html'), /ai-status-overlay[^"]*backdrop-blur/);
});

test('article content backdrop filters that cost a pass per scrolled frame stay disabled', () => {
    const layout = read('public/styles/layout.css');
    assert.match(layout, /#overlay-scroll-container \.ground-coverage[\s\S]*backdrop-filter: none !important/);
});

test('hideTooltip is a no-op on scroll events when no tooltip is pending', () => {
    const src = read('public/js/ui/tooltips.js');
    const module = vm.runInNewContext(`${src};ReaderUiTooltips`, {});
    const writes = [];
    const base = module.create();
    const app = new Proxy({...base}, {set(target, key, value) { writes.push(key); target[key] = value; return true; }});
    app.hideTooltip();
    assert.deepEqual(writes, []);
    app.customTooltipOpen = true;
    writes.length = 0;
    app.hideTooltip();
    assert.ok(writes.includes('customTooltipOpen'));
});

test('reader and AI dialogs freeze background motion and filters while leaving the feed visible', () => {
    const layout = read('public/styles/layout.css');
    const open = 'html:is([data-reader-open], .ai-status-scroll-lock)';
    const background = open + ' body > :is(main, aside)';
    const rule = layout.split('}').find(block => block.includes(background));
    assert.ok(rule, 'missing modal background rule');
    for (const part of [':not(#nested-glass)', ' *:not(#nested-glass)', ' *:not(#nested-glass)::before', ' *:not(#nested-glass)::after']) {
        assert.ok(rule.includes(background + part), 'missing feed selector ' + part);
    }
    assert.match(rule, /animation-play-state: paused !important/);
    assert.match(rule, /transition: none !important/);
    assert.match(rule, /backdrop-filter: none !important/);
    assert.doesNotMatch(rule, /(?:display:\s*none|visibility:\s*hidden|opacity:\s*0)/);

    const glow = layout.split('}').find(block => block.includes(open + ' #scroll-container .card-ambient'));
    assert.ok(glow, 'missing background glow rule');
    assert.match(glow, /display: none !important/);
});

test('the reader freezes the feed at open, through the exit transition and across a quick reopen', () => {
    const src = read('public/js/app/bootstrap.js');
    const block = src.match(/this\.\$watch\('articleOverlayOpen[^']*',[\s\S]*?\n\s*\}\);/)[0];
    const attrs = new Set();
    let update;
    vm.runInNewContext(block, {
        document: {documentElement: {toggleAttribute(name, on) { on ? attrs.add(name) : attrs.delete(name); }}},
        $watch(expression, callback) {
            update = (articleOverlayOpen, articleOverlayClosing) =>
                callback(vm.runInNewContext(expression, {articleOverlayOpen, articleOverlayClosing}));
        }
    });
    for (const [open, closing, frozen] of [
        [true, false, true], [false, true, true], [true, false, true], [false, false, false]
    ]) {
        update(open, closing);
        assert.equal(attrs.has('data-reader-open'), frozen);
    }
});

test('opaque cards and controls nested in the header/sidebar skip the per-frame backdrop pass', () => {
    const surface = read('public/card-blend/surface.css');
    assert.match(surface, /background: var\(--tint-b\) !important;[\s\S]{0,400}?backdrop-filter: none !important;/);
    assert.doesNotMatch(surface, /backdrop-filter: blur\(24px\) saturate\(160%\)/);
    const layout = read('public/styles/layout.css');
    assert.match(layout, /main > header \*:not\(#nested-glass\),\s*body > aside\.group \*:not\(#nested-glass\)\s*\{[^}]*backdrop-filter: none !important/);
});
