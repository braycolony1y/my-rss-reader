import { cleanStoredCluster } from '../smart/clustering/cluster.js';
import { normalizeBlockedKeywordEntries, articleContentFilterMatches } from '../filters/content-filter.js';
import { isRedditUrl } from '../utils/article-utils.js';

const SMART_CATEGORIES = ['news_vietnam', 'news_global', 'finance_vietnam', 'finance_global', 'tech'];
const DAY_MS = 24 * 60 * 60 * 1000;
const LIMIT = 5;

const pubDate = article => new Date(article.pubDate || 0).getTime();
const views = article => article.views || 0;
const engagement = article => views(article) + (article.clicks || 0) * 3;
const hotness = article => article.hotness || 0;
const sourceWeight = article => article.sourceWeight || 1;

function numericKey(read, article) {
    try {
        return +read(article);
    } catch {
        // Defer throwing coercions to the original comparator on surviving rows.
        return NaN;
    }
}

const newestFirst = (a, b) => b.date - a.date;
const mostViews = (a, b) => b.views - a.views;
const mostEngagement = (a, b) => b.engagement - a.engagement;
const hottestSmart = (a, b) => b.hotness - a.hotness || b.sourceWeight - a.sourceWeight || newestFirst(a, b);
const compareArticlesBy = read => (a, b) => read(b.article) - read(a.article);
const originalNewestFirst = compareArticlesBy(pubDate);
const originalHottestSmart = (a, b) =>
    (hotness(b.article) - hotness(a.article)) ||
    (sourceWeight(b.article) - sourceWeight(a.article)) ||
    originalNewestFirst(a, b);
const sortByDate = { compare: newestFirst, keys: ['date'], fallback: originalNewestFirst };
const sortByViews = { compare: mostViews, keys: ['views'], fallback: compareArticlesBy(views) };
const sortByEngagement = { compare: mostEngagement, keys: ['engagement'], fallback: compareArticlesBy(engagement) };
const sortSmart = { compare: hottestSmart, keys: ['hotness', 'sourceWeight', 'date'], fallback: originalHottestSmart };

// Keep a stable prefix of a consistent sort in one pass when every row is eligible.
function bestFive(list, compare) {
    const best = [];
    for (const row of list) {
        let index = best.length;
        if (index === LIMIT && compare(row, best[index - 1]) >= 0) continue;
        while (index > 0 && compare(row, best[index - 1]) < 0) index--;
        best.splice(index, 0, row);
        if (best.length > LIMIT) best.pop();
    }
    return best;
}

// Pure selection shared by the public prefetch API and atomic RSS publication.
export function selectUniversalPrefetchTargets(articles, smartClustersRaw, blockedKeywords, now = Date.now()) {
    const blockedKeywordEntries = normalizeBlockedKeywordEntries(blockedKeywords);
    const hasKeywords = blockedKeywordEntries.length > 0;
    const isBlocked = row => hasKeywords &&
        (row.blocked ??= articleContentFilterMatches(row.article, blockedKeywordEntries));
    const topArticlesMap = new Map();

    const takeTopFive = (list, { compare, keys, fallback }) => {
        // NaN is a tie to Array.sort, and Smart comparators can fall through to
        // another key. Removing a row before such a sort can change other ranks.
        if (list.some(row => keys.some(key => !Number.isFinite(row[key])))) {
            return list.filter(row => !isBlocked(row)).sort(fallback).slice(0, LIMIT);
        }
        if (!hasKeywords) return bestFive(list, compare);
        const top = [];
        for (const row of list.sort(compare)) {
            if (isBlocked(row)) continue;
            top.push(row);
            if (top.length === LIMIT) break;
        }
        return top;
    };

    const addTopFive = (list, order) => {
        // The five-row cut precedes URL and duplicate exclusions.
        for (const { article } of takeTopFive(list, order)) {
            const url = article.link || article.originalLink;
            if (url && !isRedditUrl(url) && !topArticlesMap.has(url)) {
                topArticlesMap.set(url, { url, title: article.title, originalLink: article.originalLink, link: article.link });
            }
        }
    };

    // The category belongs to the stored lead. Link-only projections have none.
    const smartLists = new Map(SMART_CATEGORIES.map(category => [category, []]));
    for (const stored of smartClustersRaw) {
        const list = smartLists.get(stored?.smartCategory);
        if (!list) continue;
        const article = cleanStoredCluster(stored);
        list.push({
            article,
            date: numericKey(pubDate, article),
            hotness: numericKey(hotness, article),
            sourceWeight: numericKey(sourceWeight, article)
        });
    }
    for (const list of smartLists.values()) addTopFive(list, sortSmart);

    const rows = [];
    const categories = new Map();
    for (const article of articles) {
        if (!article) continue;
        const row = { article, index: rows.length, blocked: undefined, date: 0, views: 0, engagement: 0 };
        rows.push(row);
        const category = article.category;
        if (!category) continue;
        if (!categories.has(category)) categories.set(category, []);
        categories.get(category).push(row);
    }

    // Insertion order was based on the first surviving row in the original
    // input. Stop checking each category once that row is known.
    const orderedCategories = [];
    for (const list of categories.values()) {
        const first = list.find(row => !isBlocked(row));
        if (first) orderedCategories.push({ list, index: first.index });
    }
    orderedCategories.sort((a, b) => a.index - b.index);

    // A category search may already have ruled out many rows. Reuse those
    // decisions before preparing sort keys, especially for fully blocked tabs.
    const all = [];
    for (const row of rows) {
        if (row.blocked === true) continue;
        row.date = numericKey(pubDate, row.article);
        all.push(row);
    }
    addTopFive([...all], sortByDate);

    const today = [];
    const week = [];
    const todayCutoff = now - DAY_MS;
    const weekCutoff = now - 7 * DAY_MS;
    for (const row of all) {
        if (row.blocked === true) continue;
        if ((row.date || 0) > todayCutoff) {
            row.views = numericKey(views, row.article);
            today.push(row);
        }
        if ((row.date || 0) > weekCutoff) {
            row.engagement = numericKey(engagement, row.article);
            week.push(row);
        }
    }
    addTopFive([...today], sortByEngagement);
    addTopFive(week, sortByEngagement);
    addTopFive(today, sortByViews);

    for (const { list } of orderedCategories) {
        addTopFive(list.filter(row => row.blocked !== true), sortByDate);
    }
    return [...topArticlesMap.values()];
}
