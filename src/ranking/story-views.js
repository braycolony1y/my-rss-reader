import { createHash } from 'node:crypto';
import { normalizeStateUrl, NormalizedSet } from '../utils/article-utils.js';
import { normalizeBlockedKeywordEntries } from '../filters/content-filter.js';
import { createYielder, runYielding } from '../utils/yield-budget.js';

const MAX_VIEWS = 8;
const VIEW_LIFETIME = 30 * 60000;
const SECTION_BYTES = 112 * 1024 * 1024;
const normalized = values => new Set((values || []).map(normalizeStateUrl).filter(Boolean));
const keywordTokens = values => normalizeBlockedKeywordEntries(values).map(entry => entry.normalized);

export const storyFilterKey = (hidden, blocked, read) => createHash('sha256')
    .update(JSON.stringify([[...normalized(hidden)].sort(), [...new Set(keywordTokens(blocked))].sort(), [...normalized(read)].sort()]))
    .digest('hex');

export function pendingStoryPage({ smartView }) {
    return { articles: [], hasMore: false, currentPage: 1, rankingVersion: null, viewReset: Boolean(smartView) };
}

export function storyFilterOptions(hidden, blocked, read, searchQuery = '') {
    return {
        searchQuery, hiddenSet: normalized(hidden), readSet: normalized(read),
        keywords: keywordTokens(blocked)
    };
}

export function markUnavailableSmartSources(article, unavailableSet) {
    const annotate = candidate => unavailableSet.has(candidate?.link)
        ? { ...candidate, sourceDeleted: true, sourceDeletedHasCache: false }
        : candidate;
    return {
        ...annotate(article),
        ...(Array.isArray(article.relatedArticles)
            ? { relatedArticles: article.relatedArticles.map(annotate) }
            : {})
    };
}

export function createStoryViews() {
    let ready, previous, sequence = 0, sectionBytes = 0;
    const views = new Map(), sections = new Map(), pending = new Map();
    let queue = Promise.resolve();

    function removeSection(key, entry) {
        sections.delete(key);
        sectionBytes -= entry.bytes;
        for (const [token, view] of views) {
            if (view.sectionKeys.includes(key)) views.delete(token);
        }
    }
    function release(base) {
        if (!base) return;
        for (const [token, view] of views) if (view.base === base) views.delete(token);
        for (const [key, entry] of sections) if (entry.base === base) removeSection(key, entry);
        base.close();
    }
    function install(base) {
        if (!base) return;
        if (base.identity && base.identity === ready?.identity) {
            base.close();
            return;
        }
        release(previous);
        previous = ready;
        ready = base;
        ready.sequence = ++sequence;
    }
    function section(base, destination) {
        const key = `${base.sequence}:${destination}`;
        const cached = sections.get(key);
        if (cached) {
            sections.delete(key);
            sections.set(key, cached);
            return { key, value: cached.section };
        }
        const loaded = base.load(destination);
        if (!loaded) return null;
        // The current request can still use a large section, but it cannot pin
        // it indefinitely. Eviction also clears the views that refer to it.
        if (loaded.bytes > SECTION_BYTES) return { key, value: loaded.section };
        sections.set(key, { ...loaded, base });
        sectionBytes += loaded.bytes;
        while ((sectionBytes > SECTION_BYTES || sections.size > 6) && sections.size > 1) removeSection(...sections.entries().next().value);
        return { key, value: loaded.section };
    }
    function discard(base) {
        if (base === ready) {
            ready = previous;
            previous = undefined;
        } else if (base === previous) previous = undefined;
        else return;
        release(base);
    }
    function clear() {
        release(previous);
        release(ready);
        previous = ready = undefined;
        views.clear();
    }
    async function page(query, signal) {
        const { destination, hideRead, searchQuery, readStates, hiddenStates, blockedKeywords, unavailableUrls,
            smartView, requestedPage, requestedVersion, limit } = query;
        const now = Date.now();
        for (const [token, view] of views) if (now - view.createdAt >= VIEW_LIFETIME) views.delete(token);
        const read = hideRead ? readStates : [];
        const filterKey = storyFilterKey(hiddenStates, blockedKeywords, read);
        const signature = JSON.stringify([destination, searchQuery, filterKey]);
        const prior = views.get(smartView);
        const pinned = prior?.signature === signature ? prior : null;
        const historical = !smartView && requestedPage > 1 && requestedVersion && previous?.metadata.version === requestedVersion
            ? previous : null;
        const base = pinned?.base || historical || ready;
        if (!base) return pendingStoryPage(query);
        const currentPage = smartView && !pinned ? 1 : requestedPage;
        const cacheKey = `${base.sequence}:${signature}`;
        let view = pinned || [...views.values()].find(entry => entry.cacheKey === cacheKey);
        const cacheHit = Boolean(view);
        const remember = (parts, sectionKeys) => {
            const token = `${now}-${++sequence}`;
            const result = { token, cacheKey, signature, parts, sectionKeys, createdAt: now, base };
            // A variant that yielded across a publish or an eviction may
            // finish its response but cannot re-pin the expired rows.
            if (base === ready && sectionKeys.every(key => sections.has(key))) {
                views.set(token, result);
                while (views.size > MAX_VIEWS) views.delete(views.keys().next().value);
            }
            return result;
        };
        const destinations = destination ? [destination] : base.metadata.allSections;
        let readyParts;
        if (!view && !searchQuery && base.loadView) {
            readyParts = destinations.map(name => base.loadView(name, filterKey));
            if (readyParts.every(Boolean)) view = remember(readyParts, []);
        }
        if (!view) {
            let inFlight = pending.get(cacheKey);
            if (!inFlight || inFlight.controller.signal.aborted) {
                const controller = new AbortController();
                const work = { controller, callers: 0 };
                work.promise = queue.then(async () => {
                    controller.signal.throwIfAborted();
                    const { filterStorySection, storyViewPage } = await import('./story-section.js');
                    controller.signal.throwIfAborted();
                    const options = storyFilterOptions(hiddenStates, blockedKeywords, read, searchQuery);
                    const parts = [], sectionKeys = [], yielder = createYielder();
                    const abortableYielder = { maybeYield(label) {
                        controller.signal.throwIfAborted();
                        return yielder.maybeYield(label);
                    } };
                    for (let i = 0; i < destinations.length; i++) {
                        const persisted = readyParts?.[i];
                        if (persisted) {
                            parts.push(persisted);
                            continue;
                        }
                        const loaded = section(base, destinations[i]);
                        if (!loaded) continue;
                        const part = await runYielding(filterStorySection(loaded.value, options), abortableYielder);
                        parts.push({ order: part.order, page: (start, limit, unavailable) => storyViewPage(part, start, limit, unavailable) });
                        sectionKeys.push(loaded.key);
                    }
                    return remember(parts, sectionKeys);
                }).finally(() => {
                    if (pending.get(cacheKey) === work) pending.delete(cacheKey);
                });
                queue = work.promise.catch(() => {});
                pending.set(cacheKey, work);
                inFlight = work;
            }
            inFlight.callers++;
            const disconnect = () => {
                if (--inFlight.callers === 0) inFlight.controller.abort();
            };
            signal?.addEventListener('abort', disconnect, { once: true });
            try { view = await inFlight.promise; }
            finally {
                if (!signal?.aborted) inFlight.callers--;
                signal?.removeEventListener('abort', disconnect);
            }
        }
        signal?.throwIfAborted();
        const start = (currentPage - 1) * limit;
        let offset = start, length = 0;
        const articles = [], unavailable = new NormalizedSet(unavailableUrls);
        for (const part of view.parts) {
            length += part.order.length;
            if (offset < part.order.length && articles.length < limit) {
                articles.push(...part.page(offset, limit - articles.length, unavailable));
            }
            offset = Math.max(0, offset - part.order.length);
        }
        return { articles, smartViewToken: view.token, currentPage, hasMore: start + limit < length,
            viewReset: Boolean(smartView && !pinned), cacheHit, rankingVersion: base.metadata.version, rankingComputedAt: base.metadata.now };
    }
    return { install, discard, clear, page, afterViews: callback => queue.then(callback) };
}
