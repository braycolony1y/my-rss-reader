import { articlesByLinks } from '../database/article-lookups.js';
import { readMany } from '../database/read-many.js';
import { feedPageKey, selectFeedPage, registerFeedPagePost } from '../feeds/page-selection.js';
import { createPersonalArticleHydrator, hydratePersonalArticles as hydrateSubset, wantedBase } from '../feeds/personal-articles.js';
import { canonicalIdentity } from '../board/thread-model.js';
import { isGoogleNewsArticleUrl } from '../articles/search-destination.js';
import { authMiddleware } from '../middleware/auth.js';
import { normalizeBlockedKeywordEntries, articleContentFilterMatches } from '../filters/content-filter.js';
import { NormalizedSet, NormalizedMap, mapWithConcurrency, hasArticleState, getArticleState } from '../utils/article-utils.js';
import { createFilteredFeedSnapshot, createForumViews } from '../feeds/tab-view-cache.js';
import { createYielder } from '../utils/yield-budget.js';
import VietnameseText from '../../public/js/vietnamese-text.cjs';

const EMPTY_ARRAY = Object.freeze([]);
const EMPTY_OBJECT = Object.freeze({});
const PERSONAL_LISTS = { recent: 'readStates', saved: 'savedStates', board: 'boardStates', hidden: 'hiddenStates' };
const TAB_KEYS = ['feeds', 'articles', 'readStates', 'savedStates', 'boardStates', 'hiddenStates',
    'categoryOrder', 'blockedArticleKeywords', 'smartClusterVersion'];
const TAB_READ_OPTIONS = { shared: true, feedView: true };
const FORUM_FILTER_TYPES = new Set(['hot_today', 'hot_week', 'views_today', 'views_week']);
const STORIES_FILTER_TYPES = new Set(['smart', 'stories', 'top', 'classic']);

export function registerDataRoutes({
    app,
    serveSmartData,
    env,
    prepareArticleForClient,
    prepareArticlesForClient = articles => mapWithConcurrency(articles, 6, article => prepareArticleForClient(article)),
    progress = { activeForegroundRequests: 0 },
} = {}) {
    const visibleFeed = createFilteredFeedSnapshot();
    const forumView = createForumViews();
    const hydratePersonalArticles = createPersonalArticleHydrator(env?.RSS_DATA);
    const sets = new WeakMap();
    function stateSet(states) {
        if (!sets.has(states)) sets.set(states, new NormalizedSet(states));
        return sets.get(states);
    }
    let unreadSnapshot, hiddenSnapshot, folderSnapshot, sortedBoard;
    async function countUnread(articles, read, hidden, previous) {
        const update = previous?.articles === articles;
        const old = update && await previous.result;
        const counts = old ? { total: old.total, feeds: { ...old.feeds }, categories: { ...old.categories } }
            : { feeds: {}, categories: {}, total: 0 };
        const unread = (article, read, hidden) => !hasArticleState(read, article) && !hasArticleState(hidden, article);
        const changed = new Set();
        if (old) {
            for (const [before, after] of [[previous.read, read], [previous.hidden, hidden]]) {
                if (before === after) continue;
                for (const key of before) if (!after.has(key)) changed.add(key);
                for (const key of after) if (!before.has(key)) changed.add(key);
            }
        }
        const yielder = createYielder({ budgetMs: 20 });
        const candidates = old ? (changed.size ? wantedBase(articles, changed) : []) : articles;
        for (const article of candidates) {
            const before = old && unread(article, previous.read, previous.hidden);
            const after = unread(article, read, hidden);
            if (Boolean(before) !== after) {
                const delta = after ? 1 : -1;
                counts.total += delta;
                const category = article.feedCategory || 'Others';
                for (const [table, key] of [[counts.feeds, article.feedUrl], [counts.categories, category]]) {
                    const count = (table[key] || 0) + delta;
                    if (count) table[key] = count;
                    else delete table[key];
                }
            }
            const pause = yielder.maybeYield('countUnreadFeed');
            if (pause) await pause;
        }
        return counts;
    }
    async function projectBase(values) {
        const visibleArticles = await visibleFeed(values.articles || EMPTY_ARRAY, values.blockedArticleKeywords);
        const readSet = stateSet(values.readStates || EMPTY_ARRAY);
        const hiddenSet = stateSet(values.hiddenStates || EMPTY_ARRAY);
        if (!unreadSnapshot || unreadSnapshot.articles !== visibleArticles ||
            unreadSnapshot.read !== readSet || unreadSnapshot.hidden !== hiddenSet) {
            unreadSnapshot = { articles: visibleArticles, read: readSet, hidden: hiddenSet,
                result: countUnread(visibleArticles, readSet, hiddenSet, unreadSnapshot) };
        }
        return { visibleArticles, readSet, hiddenSet, unreadCounts: await unreadSnapshot.result };
    }
    async function folderMappings(preferences) {
        if (!preferences && env.RSS_DATA.collectionRevisions) {
            const [revision] = await env.RSS_DATA.collectionRevisions(['userPreferences']);
            if (!folderSnapshot || folderSnapshot.key !== revision) {
                const result = env.RSS_DATA.getEntries('userPreferences', ['boardFolderMappings'])
                    .then(prefs => buildFolders(prefs.boardFolderMappings))
                    .catch(error => {
                        if (folderSnapshot?.result === result) folderSnapshot = undefined;
                        throw error;
                    });
                folderSnapshot = { key: revision, result };
            }
            return folderSnapshot.result;
        }
        const mappings = preferences?.boardFolderMappings;
        if (!folderSnapshot || folderSnapshot.key !== mappings) {
            folderSnapshot = { key: mappings, result: buildFolders(mappings) };
        }
        return folderSnapshot.result;
    }
    function buildFolders(mappings) {
        return new Map(Object.entries(mappings || {}).map(([url, folder]) => [canonicalIdentity(url), folder]));
    }

    async function inBoardFolder(articles, preferences, filterValue) {
        if (!filterValue) return articles;
        const folders = await folderMappings(preferences);
        return articles.filter(article => {
            const folder = folders.get(canonicalIdentity(article));
            if (folder) return folder === filterValue;
            return isGoogleNewsArticleUrl(article.originalLink) && folders.get(canonicalIdentity(article.originalLink)) === filterValue;
        });
    }

    // An SSE change can pin an article outside another device's loaded page.
    // Look up just those links so it can patch the open personal list.
    app.post('/api/data/state-cards', authMiddleware, async (req, res) => {
        const { filterType, links, filterValue, hideRead } = req.body || {};
        const list = Object.hasOwn(PERSONAL_LISTS, filterType) && PERSONAL_LISTS[filterType];
        if (!list || !Array.isArray(links) || links.length > 25
            || links.some(link => typeof link !== 'string' || link.length > 4096)) {
            return res.status(400).json({ error: 'Invalid state card request' });
        }
        const db = env.RSS_DATA;
        const keys = new Set([list, 'hiddenStates', 'blockedArticleKeywords']);
        if (hideRead) keys.add('readStates');
        if (filterType === 'recent') keys.add('recentReadAt');
        if (filterType === 'board' && filterValue && !db.getEntries) keys.add('userPreferences');
        const values = await readMany(db, [...keys], { shared: true });
        const wanted = new NormalizedSet(links);
        const active = stateSet(values[list] || EMPTY_ARRAY);
        const blocked = normalizeBlockedKeywordEntries(values.blockedArticleKeywords);
        const articleIsBlocked = article => articleContentFilterMatches(article, blocked);
        const base = (await articlesByLinks(db, 'articles', wanted, { normalized: true, includeOriginalLink: true }))
            .filter(article => !articleIsBlocked(article));
        let articles = filterType === 'hidden' ? base
            : await hydrateSubset({ db, articles: base, wanted, filterType, articleIsBlocked });
        const hidden = stateSet(values.hiddenStates || EMPTY_ARRAY);
        const read = stateSet(values.readStates || EMPTY_ARRAY);
        articles = articles.filter(article => hasArticleState(wanted, article) && hasArticleState(active, article)
            && !articleIsBlocked(article) && (filterType === 'hidden' || !hasArticleState(hidden, article))
            && (!hideRead || filterType === 'recent' || filterType === 'hidden' || !hasArticleState(read, article)));
        if (filterType === 'board') articles = await inBoardFolder(deduplicateBoardArticles(articles), values.userPreferences, filterValue);
        if (filterType === 'recent') {
            const timeline = new NormalizedMap(Object.entries(values.recentReadAt || EMPTY_OBJECT));
            articles = articles.filter(article => (Number(getArticleState(timeline, article)) || Date.parse(article.pubDate))
                > Date.now() - 7 * 24 * 60 * 60 * 1000);
        }
        res.json({ articles: await prepareArticlesForClient(articles, { batchMetadata: true }) });
    });

    app.get('/api/data', authMiddleware, registerFeedPagePost(app, authMiddleware, async (req, res) => {
        progress.activeForegroundRequests++;
        try {
        const startedAt = performance.now();
        res.setHeader?.('X-Keyword-Matching-Version', String(VietnameseText.version));
        const filterType = req.query.filterType || 'today';
        // Stories is the only view. Old links used filterType smart (with smartMode top or classic),
        // or the view names below; they all open Stories.
        if (STORIES_FILTER_TYPES.has(String(filterType).toLowerCase())) return await serveSmartData(req, res);

        const lean = req.query.lean === '1';
        const filterValue = req.query.filterValue || '';
        const keys = [...TAB_KEYS];
        if (!lean || filterType === 'recent') keys.push('recentReadAt');
        if (!lean || (filterType === 'board' && filterValue && !env.RSS_DATA.getEntries)) keys.push('userPreferences');
        const values = await readMany(env.RSS_DATA, keys, TAB_READ_OPTIONS);
        const { feeds, readStates, savedStates, boardStates,
            hiddenStates, recentReadAt, categoryOrder, userPreferences, blockedArticleKeywords,
            smartClusterVersion } = values;
        const loadedAt = performance.now();
        const { visibleArticles, readSet, hiddenSet, unreadCounts } = await projectBase(values);
        const savedSet = stateSet(savedStates || EMPTY_ARRAY);
        const boardSet = stateSet(boardStates || EMPTY_ARRAY);
        const timeline = recentReadAt || EMPTY_OBJECT;

        const hideRead = req.query.hideRead === 'true';
        const simpleStreamingView = filterType === 'category' || filterType === 'feed';
        const orderedFeedView = simpleStreamingView || filterType === 'today';
        const forum = FORUM_FILTER_TYPES.has(filterType);
        let filteredArticles = visibleArticles;
        if (filterType === 'hidden') {
            if (hiddenSnapshot?.articles !== visibleArticles || hiddenSnapshot.hidden !== hiddenSet) {
                const index = new NormalizedMap((hiddenStates || []).map((link, i) => [link, i]));
                hiddenSnapshot = { articles: visibleArticles, hidden: hiddenSet,
                    result: visibleArticles.filter(article => hasArticleState(hiddenSet, article))
                        .sort((a, b) => getArticleState(index, b) - getArticleState(index, a)) };
            }
            filteredArticles = hiddenSnapshot.result;
        } else if (forum) {
            filteredArticles = forumView(visibleArticles, hiddenSet, filterType);
        } else if (!orderedFeedView) {
            if (filterType === 'recent' || filterType === 'saved' || filterType === 'board') {
                const wanted = filterType === 'board' ? boardSet : filterType === 'saved' ? savedSet : readSet;
                const entries = normalizeBlockedKeywordEntries(blockedArticleKeywords);
                filteredArticles = await hydratePersonalArticles({
                    articles: visibleArticles, wanted, filterType,
                    keywordSignature: JSON.stringify(entries.map(entry => entry.normalized).sort()),
                    articleIsBlocked: article => articleContentFilterMatches(article, entries)
                });
            }
            if (filterType !== 'board' && hiddenSet.size) filteredArticles = filteredArticles.filter(article => !hasArticleState(hiddenSet, article));
            if (filterType === 'recent') {
                const oneWeekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
                const readIndex = new NormalizedMap((readStates || []).map((link, i) => [link, i]));
                const recentReadIndex = new NormalizedMap(Object.entries(timeline));
                const hasRecentTimeline = recentReadIndex.size > 0;
                filteredArticles = filteredArticles
                    .filter(a => {
                        if (!hasArticleState(readSet, a)) return false;
                        const explicitReadAt = Number(getArticleState(recentReadIndex, a) || 0);
                        if (explicitReadAt) return explicitReadAt > oneWeekAgo;
                        // Migration fallback: keep the old seven-day Recently Read
                        // population until each article naturally receives an explicit
                        // lastReadAt. Explicit timestamps always rank above this tier.
                        return new Date(a.pubDate || 0).getTime() > oneWeekAgo;
                    })
                    .sort((a, b) => {
                        if (hasRecentTimeline) {
                            const aAt = Number(getArticleState(recentReadIndex, a) || 0);
                            const bAt = Number(getArticleState(recentReadIndex, b) || 0);
                            if (aAt || bAt) return (bAt > 0) - (aAt > 0) || bAt - aAt;
                        }
                        return Number(getArticleState(readIndex, b) || 0) - Number(getArticleState(readIndex, a) || 0);
                    });
            } else if (filterType === 'saved') {
                const savedIndex = new NormalizedMap((savedStates || []).map((link, i) => [link, i]));
                filteredArticles = filteredArticles.filter(a => hasArticleState(savedSet, a));
                if (hideRead) filteredArticles = filteredArticles.filter(a => !hasArticleState(readSet, a));
                filteredArticles.sort((a, b) => getArticleState(savedIndex, b) - getArticleState(savedIndex, a));
            } else if (filterType === 'board') {
                if (sortedBoard?.input !== filteredArticles || sortedBoard.hidden !== hiddenSet || sortedBoard.board !== boardSet) {
                    const index = new NormalizedMap((boardStates || []).map((link, i) => [link, i]));
                    sortedBoard = { input: filteredArticles, hidden: hiddenSet, board: boardSet,
                        result: deduplicateBoardArticles(filteredArticles.filter(article =>
                            !hasArticleState(hiddenSet, article) && hasArticleState(boardSet, article)))
                            .sort((a, b) => getArticleState(index, b) - getArticleState(index, a)) };
                }
                filteredArticles = sortedBoard.result;
                filteredArticles = await inBoardFolder(filteredArticles, userPreferences, filterValue);
                if (hideRead) filteredArticles = filteredArticles.filter(a => !hasArticleState(readSet, a));
            }
            if (hideRead && filterType !== 'recent' && filterType !== 'saved' && filterType !== 'board') {
                filteredArticles = filteredArticles.filter(article => !hasArticleState(readSet, article));
            }
        }

        const matchesSearch = !orderedFeedView && VietnameseText.searchMatcher(req.query.searchQuery);
        if (matchesSearch) {
            filteredArticles = filteredArticles.filter(a =>
                matchesSearch(a.title) ||
                matchesSearch(a.feedTitle) ||
                matchesSearch(a.content)
            );
        }

        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(500, Math.max(1, parseInt(req.query.limit) || 40));
        const startIndex = (page - 1) * limit;
        const endIndex = page * limit;

        let pageSourceArticles;
        let hasMore = false;

        if (orderedFeedView) {
            const query = simpleStreamingView ? req.query : { ...req.query, filterType, feedPageMode: undefined };
            const selection = selectFeedPage({ articles: visibleArticles, query,
                body: req.body, hiddenSet, readSet, page, limit });
            pageSourceArticles = selection.articles;
            hasMore = selection.hasMore;
        } else {
            hasMore = endIndex < filteredArticles.length;

            pageSourceArticles =
                filteredArticles.slice(
                    startIndex,
                    endIndex
                );
        }

        const filteredAt = performance.now();

        const preparedArticles = await prepareArticlesForClient(pageSourceArticles, { batchMetadata: true });
        const paginatedArticles = simpleStreamingView && req.query.feedPageMode === 'unseen'
            ? preparedArticles.map((article, index) => ({ ...article, feedPageKey: feedPageKey(pageSourceArticles[index]) }))
            : preparedArticles;

        res.setHeader?.(
            'Server-Timing',
            `data;dur=${(loadedAt - startedAt).toFixed(1)}, `
            + `filter;dur=${(filteredAt - loadedAt).toFixed(1)}, `
            + `cards;dur=${(performance.now() - filteredAt).toFixed(1)}`
        );
        if (req.query.cardsOnly === '1') return res.json({ articles: paginatedArticles, hasMore, currentPage: page });
        res.json({
            feeds: feeds || EMPTY_ARRAY,
            articles: paginatedArticles,
            readStates: readStates || EMPTY_ARRAY,
            savedStates: savedStates || EMPTY_ARRAY,
            boardStates: boardStates || EMPTY_ARRAY,
            hiddenStates: hiddenStates || EMPTY_ARRAY,
            // lean=1: the client already holds these (about 85% of a Read Later
            // payload); it keeps its copy when the fields are absent.
            ...(lean ? {} : { recentReadAt: timeline, userPreferences: userPreferences || EMPTY_OBJECT }),
            categoryOrder: categoryOrder || EMPTY_ARRAY,
            hasMore,
            currentPage: page,
            feedPageMode: simpleStreamingView && req.query.feedPageMode === 'unseen' ? 'unseen' : undefined,
            unreadCounts,
            smartClusterVersion: smartClusterVersion || ''
        });
        } finally {
            progress.activeForegroundRequests = Math.max(0, progress.activeForegroundRequests - 1);
        }
    }));

    return {
        async warm() {
            await projectBase(await readMany(env.RSS_DATA, [...TAB_KEYS, 'recentReadAt', 'userPreferences'], TAB_READ_OPTIONS));
        }
    };
}

export function deduplicateBoardArticles(articles) {
    const unique = new Map();
    for (const article of articles) {
        let id; try { id = canonicalIdentity(article); } catch { id = article.link; }
        const previous = unique.get(id);
        if (!previous || (!previous.image && article.image)) unique.set(id, article);
    }
    return [...unique.values()];
}
