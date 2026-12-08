import test from 'node:test';
import assert from 'node:assert/strict';
import { selectUniversalPrefetchTargets } from '../src/feeds/prefetch-targets.js';
import { cleanStoredCluster } from '../src/smart/clustering/cluster.js';
import { normalizeBlockedKeywordEntries, articleContentFilterMatches } from '../src/filters/content-filter.js';
import { isRedditUrl } from '../src/utils/article-utils.js';

// Selection oracle copied from 5dc9aa3. Keep its eager filtering and comparators.
function selectAt5dc9aa3(articles, smartClustersRaw, blockedKeywords, now = Date.now()) {
    const blockedKeywordEntries = normalizeBlockedKeywordEntries(blockedKeywords);
    const articleIsBlocked = article => articleContentFilterMatches(article, blockedKeywordEntries);
    const safeDate = dateVal => { try { const d = new Date(dateVal); return isNaN(d.getTime()) ? 0 : d.getTime(); } catch(e) { return 0; } };
    const smartClusters = smartClustersRaw.map(c => cleanStoredCluster(c)).filter(a => a && !articleIsBlocked(a));
    const activeArticles = articles.filter(a => a && !articleIsBlocked(a));

    const topArticlesMap = new Map();
    const addTopFive = (list) => {
        if (!Array.isArray(list)) return;
        for (let i = 0; i < Math.min(5, list.length); i++) {
            const art = list[i];
            if (!art) continue;
            const url = art.link || art.originalLink;
            if (url && !isRedditUrl(url) && !topArticlesMap.has(url)) {
                topArticlesMap.set(url, { url, title: art.title, originalLink: art.originalLink, link: art.link });
            }
        }
    };

    // 1. Smart tabs top 5 each
    const smartCategories = ['news_vietnam', 'news_global', 'finance_vietnam', 'finance_global', 'tech'];
    for (const cat of smartCategories) {
        const catArticles = smartClusters.filter(a => {
            if (cat === 'news_vietnam' || cat === 'news_global') return ['news_vietnam', 'news_global'].includes(a.smartCategory) && (cat === 'news_vietnam' ? a.smartCategory === 'news_vietnam' : a.smartCategory === 'news_global');
            if (cat === 'finance_vietnam' || cat === 'finance_global') return ['finance_vietnam', 'finance_global'].includes(a.smartCategory) && (cat === 'finance_vietnam' ? a.smartCategory === 'finance_vietnam' : a.smartCategory === 'finance_global');
            return a.smartCategory === cat;
        }).sort((a, b) =>
            (b.hotness || 0) - (a.hotness || 0) ||
            (b.sourceWeight || 1) - (a.sourceWeight || 1) ||
            (new Date(b.pubDate || 0).getTime()) - (new Date(a.pubDate || 0).getTime())
        );
        addTopFive(catArticles);
    }

    // 2. Standard main tabs top 5 each
    const todaySorted = [...activeArticles].sort((a, b) => (new Date(b.pubDate || 0).getTime()) - (new Date(a.pubDate || 0).getTime()));
    addTopFive(todaySorted);

    const hotToday = activeArticles.filter(a => safeDate(a.pubDate) > now - 24 * 60 * 60 * 1000)
        .sort((a, b) => ((b.views || 0) + (b.clicks || 0) * 3) - ((a.views || 0) + (a.clicks || 0) * 3));
    addTopFive(hotToday);

    const hotWeek = activeArticles.filter(a => safeDate(a.pubDate) > now - 7 * 24 * 60 * 60 * 1000)
        .sort((a, b) => ((b.views || 0) + (b.clicks || 0) * 3) - ((a.views || 0) + (a.clicks || 0) * 3));
    addTopFive(hotWeek);

    const viewsToday = [...activeArticles].filter(a => safeDate(a.pubDate) > now - 24 * 60 * 60 * 1000)
        .sort((a, b) => (b.views || 0) - (a.views || 0));
    addTopFive(viewsToday);

    // 3. Every Category tab top 5 each
    const allCategories = new Set(activeArticles.map(a => a.category).filter(Boolean));
    for (const catName of allCategories) {
        const catList = activeArticles.filter(a => a.category === catName)
            .sort((a, b) => (new Date(b.pubDate || 0).getTime()) - (new Date(a.pubDate || 0).getTime()));
        addTopFive(catList);
    }

    const toProcess = Array.from(topArticlesMap.values());
    return toProcess;
}

const now = Date.parse('2026-12-07T10:00:00Z');
const day = 24 * 60 * 60 * 1000;
const blocked = ['blocked & marker'];
const article = (id, fields = {}) => ({
    title: String(id),
    link: 'https://example.test/' + id,
    pubDate: now - day / 2,
    ...fields
});

test('invalid keys in blocked rows retain the eager sort order', () => {
    const rows = [
        article('older', {pubDate: now - 3 * day}),
        article('blocked', {pubDate: 'invalid', summary: '<b>Blocked &amp; marker</b>'}),
        ...Array.from({length: 4}, (_, i) => article('newer-' + i, {pubDate: now - 2 * day}))
    ];
    const expected = ['newer-0', 'newer-1', 'newer-2', 'newer-3', 'older'];
    assert.deepEqual(selectUniversalPrefetchTargets(rows, [], blocked, now).map(row => row.title), expected);

    // The same instability can occur independently in the engagement lists.
    const hotRows = rows.map((row, i) => ({
        ...row, pubDate: now, views: i === 1 ? 'unknown' : i === 0 ? 1 : 2
    }));
    const alreadySelected = Array.from({length: 5}, (_, i) => article('top-' + i, {
        pubDate: now + day, views: 0, smartCategory: 'tech'
    }));
    assert.deepEqual(selectUniversalPrefetchTargets([...alreadySelected, ...hotRows], alreadySelected, blocked, now)
        .map(row => row.title), [...alreadySelected.map(row => row.title), ...expected]);

    const smart = rows.map(row => ({...row, smartCategory: 'tech', hotness: 10, sourceWeight: 1}));
    assert.deepEqual(selectUniversalPrefetchTargets([], smart, blocked, now).map(row => row.title), expected);
});

test('categories follow their first surviving input rows and the row limit precedes URL checks', () => {
    const standard = [
        ...Array.from({length: 5}, (_, i) => article('main-' + i, {views: 10})),
        article('blocked-A', {category: 'A', subtitle: 'Blocked & marker', pubDate: now - 2 * day}),
        article('blocked-only', {category: 'Z', subtitle: 'Blocked & marker', pubDate: now - 2 * day}),
        article('B', {category: 'B', pubDate: now - 2 * day}),
        article('A', {category: 'A', pubDate: now - 2 * day})
    ];
    const duplicate = article('chosen', {smartCategory: 'news_vietnam'});
    const smart = [
        duplicate,
        {...duplicate, title: 'duplicate', smartCategory: 'tech', hotness: 10},
        article('reddit', {smartCategory: 'tech', hotness: 9, link: 'https://www.reddit.com/r/example/'}),
        article('missing', {smartCategory: 'tech', hotness: 8, link: null}),
        article('alias', {smartCategory: 'tech', hotness: 7, link: '', originalLink: 'https://example.test/alias'}),
        article('blocked', {smartCategory: 'tech', hotness: 7, content: 'Blocked &amp; marker'}),
        article('fifth', {smartCategory: 'tech', hotness: 6}),
        article('sixth', {smartCategory: 'tech', hotness: 5})
    ];
    assert.deepEqual(selectUniversalPrefetchTargets(standard, smart, blocked, now).map(row => row.title),
        ['chosen', 'alias', 'fifth', 'main-0', 'main-1', 'main-2', 'main-3', 'main-4', 'B', 'A']);
});

test('finite lists skip keyword checks beyond their first five surviving rows', () => {
    const reads = [];
    const rows = Array.from({length: 110}, (_, i) => Object.defineProperty(article(i, {
        category: i < 100 ? 'A' : 'B',
        pubDate: now - i,
        views: 110 - i,
        clicks: 0
    }), 'description', {
        get() {
            reads.push(i);
            return i === 0 || i === 100 ? 'Blocked & marker' : 'visible';
        }
    }));
    const result = selectUniversalPrefetchTargets(rows, [], blocked, now);
    assert.deepEqual(result.map(row => row.title), ['1', '2', '3', '4', '5', '101', '102', '103', '104', '105']);
    assert.deepEqual(reads.toSorted((a, b) => a - b), [0, 1, 2, 3, 4, 5, 100, 101, 102, 103, 104, 105]);

    const smartReads = [];
    const smart = Array.from({length: 100}, (_, i) => Object.defineProperty(article('smart-' + i, {
        hotness: 100 - i,
        smartCategory: i === 0 ? 'other' : 'tech'
    }), 'description', {
        get() {
            smartReads.push(i);
            return i === 1 ? 'Blocked & marker' : 'visible';
        }
    }));
    assert.deepEqual(selectUniversalPrefetchTargets([], smart, blocked, now).map(row => row.title),
        ['smart-2', 'smart-3', 'smart-4', 'smart-5', 'smart-6']);
    assert.deepEqual(smartReads, [1, 2, 3, 4, 5, 6]);
});

test('seeded small selections match 5dc9aa3 in order and values', () => {
    const seed = 0x5dc9aa3;
    let state = seed;
    const random = n => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor(state / 0x100000000 * n);
    };
    const pick = list => list[random(list.length)];
    const currentDates = [now, now, now - day, now - day + 1, now - 2 * day, now - 7 * day, now - 8 * day];
    const malformedDates = [undefined, null, '', 0, 'bad date', NaN, Infinity, '2026-12-06'];
    const finiteKeys = [undefined, null, 0, 1, 1, -2, 4, '3', '10', '', NaN];
    const malformedKeys = ['unknown', Infinity, -Infinity, 'Infinity', {}, [2], true];
    const categories = ['A', 'A', 'B', 'B', 'C', '', null, undefined];
    const smartCategories = ['tech', 'tech', 'news_global', 'news_vietnam', 'finance_vietnam', 'finance_global', 'other'];

    for (let sample = 0; sample < 3000; sample++) {
        const dates = sample % 3 ? currentDates : [...currentDates, ...malformedDates];
        const keys = sample % 4 ? finiteKeys : [...finiteKeys, ...malformedKeys];
        const odds = pick([0, 10, 35, 70, 95, 100]);
        const row = id => {
            const isBlocked = random(100) < odds;
            const blockField = pick(['description', 'content', 'contentSnippet', 'subtitle', 'summary']);
            const fields = {
                pubDate: pick(dates),
                category: pick(categories),
                [blockField]: isBlocked ? '<b>BLOCKED &amp; marker</b>' : 'visible'
            };
            if (random(5)) fields.views = pick(keys);
            if (random(5)) fields.clicks = pick(keys);
            switch (random(7)) {
                case 0: fields.link = 'https://www.reddit.com/r/example/'; break;
                case 1: fields.link = undefined; break;
                case 2: fields.link = 'https://example.test/duplicate-' + random(5); break;
                case 3: fields.link = ''; fields.originalLink = 'https://example.test/duplicate-' + random(5); break;
            }
            return article(id, fields);
        };
        const rows = Array.from({length: random(48)}, (_, i) => random(16) ? row('article-' + i) : null);
        const smart = Array.from({length: random(28)}, (_, i) => {
            const lead = {
                ...row('smart-' + i),
                smartCategory: pick(smartCategories),
                hotness: pick(keys),
                sourceWeight: pick(keys)
            };
            if (random(2)) lead.relatedArticles = [row('related-' + i), {link: lead.link}, null];
            if (random(2)) lead.verification = {};
            if (random(4) === 0) return {link: lead.link, relatedArticles: lead.relatedArticles?.filter(Boolean)
                .map(({link}) => ({link}))};
            return lead;
        });
        const keywords = pick([[], blocked, [' absent ', 'BLOCKED & MARKER', 'blocked &amp; marker']]);
        const time = pick([now, now + day, -1]);
        const message = 'seed ' + seed.toString(16) + ', sample ' + sample;
        assert.deepEqual(selectUniversalPrefetchTargets(rows, smart, keywords, time),
            selectAt5dc9aa3(rows, smart, keywords, time), message);
    }
});
