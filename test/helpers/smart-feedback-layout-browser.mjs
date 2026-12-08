import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import puppeteer from 'puppeteer-core';
import { startFixtureServer } from './frontend-refactor/server.js';

const publishers = ['International News Desk', 'Daily Journal', 'City Press', 'Morning Post', 'The Times'];
const colors = ['#255892', '#ab3226', '#126653', '#633f8d', '#843a69'];
const icon = index => 'data:image/svg+xml,' + encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><rect width="20" height="20" rx="4" fill="${colors[index]}"/><text x="10" y="15" text-anchor="middle" fill="white" font-size="14">${publishers[index][0]}</text></svg>`
);

test('Smart publisher orbs clear feedback and show the overflow control only when needed', async () => {
    const server = await startFixtureServer({ transformResponse(value, url) {
        if (url.pathname === '/api/session') return { authenticated: true };
        if (url.pathname !== '/api/data') return value;
        return { ...value, articles: [4, 5].map((count, index) => ({
            ...value.articles[index], sourceCount: count, feedTitle: publishers[0], feedIcon: icon(0),
            primarySource: { domain: 'fixture.test', name: 'International Daily Journal', icon: icon(1) },
            relatedArticles: publishers.slice(1, count).map((name, index) => ({
                link: `https://publisher-${index}.test/story`, feedTitle: name, feedIcon: icon(index + 1)
            }))
        })) };
    } });
    let browser;
    try {
        browser = await puppeteer.launch({ executablePath: process.env.CHROMIUM_PATH || '/snap/bin/chromium',
            headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-breakpad'] });
        const page = await browser.newPage();
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        if (process.env.CARD_ALPINE_ROOT) {
            await page.setRequestInterception(true);
            page.on('request', request => {
                const url = new URL(request.url());
                if (url.origin === server.url || url.protocol === 'data:') return request.continue();
                const script = /^\/npm\/(@alpinejs\/collapse|alpinejs)@[^/]+\/dist\/cdn\.min\.js$/.exec(url.pathname);
                if (url.hostname !== 'cdn.jsdelivr.net' || !script) return request.abort();
                return readFile(path.join(process.env.CARD_ALPINE_ROOT, script[1], 'dist/cdn.min.js'))
                    .then(body => request.respond({ contentType: 'text/javascript', body }));
            });
        }
        await page.setViewport({ width: 1440, height: 1050 });
        await page.setCookie({ name: 'auth', value: 'true', url: server.url });
        await page.evaluateOnNewDocument(() => localStorage.setItem('theme', 'glass-light'));
        await page.goto(`${server.url}/#smart/news_vietnam`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.article-card[data-shared-card-style="desktop"][data-story-blend]');
        for (const [theme, layout] of [['glass-light', 'standard'], ['glass-light', 'top'], ['glass', 'standard'], ['classic', 'standard']]) {
            for (const [viewport, width] of [[1440, 1100], [1140, 830], [900, 700], [800, 642], [800, 640], [700, 650], [390, null]]) {
                await page.setViewport({ width: viewport, height: 1050 });
                await page.$$eval('.article-card', (cards, { theme, layout, width }) => {
                    Alpine.$data(document.body).theme = theme;
                    // The current Smart template emits standard cards. Exercise the Top CSS with the same controls.
                    for (const card of cards) {
                        card.dataset.imageLayout = layout;
                        card.style.setProperty('width', width ? `${width}px` : '', 'important');
                    }
                }, { theme, layout, width });
                await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
                const cards = await page.$$eval('.article-card', cards => cards.map(card => {
                    const bounds = card.getBoundingClientRect();
                    const rect = node => {
                        const r = node.getBoundingClientRect();
                        return { left: r.left - bounds.left, top: r.top - bounds.top, right: r.right - bounds.left,
                            bottom: r.bottom - bounds.top, width: r.width, height: r.height };
                    };
                    const row = card.querySelector('.story-coverage-orbs');
                    const more = row.querySelector('.story-coverage-more');
                    return { width: bounds.width, shared: card.dataset.sharedCardStyle, mobile: card.dataset.mobileClean,
                        feedback: rect(card.querySelector('.smart-feedback-button')), row: rect(row),
                        orbs: [...row.querySelectorAll('.story-coverage-orb')].map(rect).filter(r => r.width),
                        more: more.getClientRects().length ? more.textContent : '',
                        text: [...card.querySelectorAll('.article-metadata > :not(template), .article-card-heading h2')].map(rect) };
                }));
                assert.equal(cards.length, 2);
                for (const [index, card] of cards.entries()) {
                    const label = `${theme}/${layout}, ${card.width}px card, ${viewport}px viewport, ${index + 4} publishers`;
                    const gap = card.feedback.left - Math.max(...card.orbs.map(orb => orb.right));
                    console.log(JSON.stringify({ label, gap, button: card.feedback, row: card.row, orbs: card.orbs }));
                    if (width) assert.equal(card.width, width, label);
                    if (theme === 'glass-light' && viewport < 768) assert.equal(card.mobile, '1', label);
                    if (theme === 'glass-light' && layout === 'standard' && width >= 642 && viewport >= 768) {
                        assert.equal(card.shared, 'desktop', label);
                    }
                    assert.equal(card.orbs.length, index + 4, label);
                    assert.equal(card.more, index ? '+1' : '', label);
                    assert.ok(card.feedback.width > 0 && gap >= 8, `${label}: gap ${gap}px`);
                    if (card.width >= 640) for (const orb of card.orbs) {
                        assert.ok(orb.left >= card.row.left - .1 && orb.right <= card.row.right + .1, `${label}: orb fits row`);
                        assert.ok(!card.text.some(r => r.width && r.height && orb.left < r.right && orb.right > r.left
                            && orb.top < r.bottom && orb.bottom > r.top), `${label}: clear of metadata and heading`);
                    }
                }
                if (process.env.CARD_SCREENSHOT && theme === 'glass-light' && layout === 'standard' && width === 830) {
                    await (await page.$('.article-card')).screenshot({ path: process.env.CARD_SCREENSHOT });
                }
            }
        }
        assert.deepEqual(errors, []);
    } finally {
        await browser?.close();
        server.close();
    }
});
