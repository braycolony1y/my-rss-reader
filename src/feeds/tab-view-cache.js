import { BLOCKED_ARTICLE_FIELDS, normalizeBlockedKeywordEntries, normalizeBlockedText } from '../filters/content-filter.js';
import { createYielder } from '../utils/yield-budget.js';
import { hasArticleState } from '../utils/article-utils.js';

const day = 24 * 60 * 60 * 1000;
const vnOffset = 7 * 60 * 60 * 1000;
const stickyIds = ['.1216621/', '.641432/', '.617079/'];

export function createFilteredFeedSnapshot() {
    const texts = new WeakMap();
    let previous;
    async function project(entries, candidate) {
        if (!entries.length) return candidate;
        if (!candidate.length) return candidate;
        const yielder = createYielder({ budgetMs: 20 });
        const visible = [];
        for (const article of candidate) {
            let fields = texts.get(article);
            if (!fields) {
                fields = BLOCKED_ARTICLE_FIELDS.filter(({ key }) => article[key])
                    .map(({ key }) => normalizeBlockedText(article[key]));
                texts.set(article, fields);
            }
            if (!fields.some(value => entries.some(entry => value.includes(entry.normalized)))) visible.push(article);
            const pause = yielder.maybeYield('filterFeedKeywords');
            if (pause) await pause;
        }
        return visible.length === candidate.length ? candidate : visible;
    }
    return (articles, values) => {
        const entries = normalizeBlockedKeywordEntries(values);
        const keys = new Set(entries.map(entry => entry.normalized));
        const signature = JSON.stringify([...keys].sort());
        if (previous?.articles === articles && previous.signature === signature) return previous.result;
        const prior = previous;
        const additive = prior?.articles === articles && [...prior.keys].every(key => keys.has(key));
        const result = (async () => additive
            ? project(entries.filter(entry => !prior.keys.has(entry.normalized)), await prior.result)
            : project(entries, articles))();
        // An empty delta is only possible after an equivalent normalized
        // request, which returns the existing result above.
        previous = { articles, signature, keys, result };
        return result;
    };
}

export function createForumViews() {
    let snapshot;
    return (articles, hidden, filterType, now = Date.now()) => {
        if (snapshot?.articles !== articles || snapshot.hidden !== hidden) {
            const pools = [[], []];
            for (const article of articles) {
                const source = article.feedUrl;
                if (!source || stickyIds.some(id => article.link?.includes(id)) || hasArticleState(hidden, article)) continue;
                if (source.includes('diem-bao.33')) pools[0].push(article);
                else if (source.includes('chuyen-tro-linh-tinh-tm.17')) pools[1].push(article);
            }
            snapshot = { articles, hidden, pools, views: new Map() };
        }
        const cached = snapshot.views.get(filterType);
        if (cached && now < cached.expiresAt && now >= cached.builtAt) return cached.articles;
        const today = filterType.endsWith('_today');
        const vnDay = Math.floor((now + vnOffset) / day);
        let expiresAt = today ? (vnDay + 1) * day - vnOffset : Infinity;
        const sort = filterType.startsWith('views_')
            ? (a, b) => (b.viewCount || 0) - (a.viewCount || 0) || (b.replyCount || 0) - (a.replyCount || 0)
            : (a, b) => (b.replyCount || 0) - (a.replyCount || 0) || (b.viewCount || 0) - (a.viewCount || 0);
        function topFive(pool) {
            const exact = [], week = [], other = [];
            for (const article of pool) {
                const created = Date.parse(article.createDate);
                const weekEnd = created + 7 * day;
                if (weekEnd >= now) expiresAt = Math.min(expiresAt, weekEnd + 1);
                if (article.createDate && (today ? Math.floor((created + vnOffset) / day) === vnDay : weekEnd >= now)) exact.push(article);
                else if (!article.createDate || weekEnd >= now) week.push(article);
                else other.push(article);
            }
            const top = exact.sort(sort).slice(0, 5);
            const seen = new Set(exact.map(article => article.link));
            if (top.length < 5) {
                const fallback = week.filter(article => !seen.has(article.link)).sort(sort);
                top.push(...fallback.slice(0, 5 - top.length));
                for (const article of fallback) seen.add(article.link);
            }
            if (top.length < 5) top.push(...other.filter(article => !seen.has(article.link)).sort(sort).slice(0, 5 - top.length));
            return top;
        }
        const result = snapshot.pools.flatMap(topFive).sort(sort);
        snapshot.views.set(filterType, { articles: result, expiresAt, builtAt: now });
        return result;
    };
}
