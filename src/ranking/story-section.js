import { normalizeStateUrl } from '../utils/article-utils.js';
import { storyMembers, rankStory } from '../articles/story-ranking.js';
import { contentFilterFieldValues } from '../filters/content-filter.js';
import { embeddingCacheKey } from '../smart/embeddings/index.js';
import { classicStoryFields, sectionOf, toRankingCluster } from './classic.js';
import { markUnavailableSmartSources } from './story-views.js';
import { applyHotFloor } from './hot-floor.js';
import { loadModel } from './model.js';
import { prepareStoryFeatures, rescoreStoryNovelty, scorePreparedStory } from './score.js';
import { indexStoryNeighbors, noveltyFromNeighbors, sameNoveltyInput, storyViewNovelty } from './story-neighbors.js';
import VietnameseText from '../../public/js/vietnamese-text.cjs';

const urlKeys = member => [...new Set([normalizeStateUrl(member.link), normalizeStateUrl(member.originalLink)].filter(Boolean))];
const blockedTexts = member => contentFilterFieldValues(member).map(field => field.normalized);
const hasState = (set, keys) => keys.some(key => set.has(key));

const legacyFields = (article, section, now) => {
    const ranking = rankStory(storyMembers(article), section, now, null);
    return { ranking, hotness: ranking.score, sourceCount: ranking.independentSources };
};
const sectionFilter = destination => destination.startsWith('tech_') ? 'tech' : destination;

export function* buildStorySection(articles, destination, now, vectorOf, mode, prior) {
    const entries = [], model = mode === 'legacy' ? null : loadModel();
    for (const article of articles) {
        const members = storyMembers(article);
        const cluster = model && prepareStoryFeatures(toRankingCluster(article, destination, vectorOf), now);
        entries.push({ article, link: article.link, cluster, memberKeys: members.map(urlKeys),
            texts: members.map(member => [...new Set(blockedTexts(member))]) });
        yield 'prepareRankedStory';
    }
    const index = model ? yield* indexStoryNeighbors(entries, prior) : { byFeed: new Map(), comparisons: 0 };
    for (const entry of entries) {
        if (model) {
            entry.novelty = noveltyFromNeighbors(entry.nearest || []);
            const { cluster } = entry;
            entry.score = scorePreparedStory(cluster, entry.novelty, now, model, undefined, undefined, {
                captureNovelty: tail => { entry.noveltyScoreTail = tail; }
            });
            entry.tight = cluster._sf.tight;
            if (cluster.members.length > 1) entry.memberVectors = cluster.members.map(member => member.vec);
            entry.cluster = { id: cluster.id, feed: cluster.feed, _t0: cluster._t0, _vec: cluster._vec };
        } else entry.fields = legacyFields(entry.article, sectionFilter(destination), now);
        yield 'scoreBaseStory';
    }
    return { entries, destination, now, mode, ...index, order: orderStories(entries, mode) };
}

function orderStories(selected, mode) {
    const feeds = new Map();
    for (let index = 0; index < selected.length; index++) {
        const row = selected[index];
        if (!row) continue;
        const feed = row.score?.feed || '';
        if (!feeds.has(feed)) feeds.set(feed, []);
        feeds.get(feed).push(mode === 'legacy' ? index : { ...row.score, index });
    }
    if (mode === 'legacy') return (feeds.get('') || []).sort((a, b) =>
        selected[b].fields.hotness - selected[a].fields.hotness ||
        selected[b].fields.ranking.updatedAt.localeCompare(selected[a].fields.ranking.updatedAt) ||
        selected[a].link.localeCompare(selected[b].link));
    return [...feeds.values()].flatMap(feed => applyHotFloor(feed).map(score => score.index));
}

const promote = (article, members) => ({
    ...article, ...members[0], isCluster: true, clusterId: article.clusterId,
    relatedArticles: members.slice(1), clusterCount: members.length,
    ...(members[0] !== article && { contentFilterLeadTexts: contentFilterFieldValues(article).map(field => field.text.toLowerCase()) })
});

function withMemberSubset(entry, original, indices, destination, now, model) {
    const members = storyMembers(original);
    const article = promote(original, indices.map(index => members[index]));
    if (!model) return { article, link: article.link, fields: legacyFields(article, sectionFilter(destination), now) };
    const vectors = new Map();
    members.forEach((member, index) => {
        const vec = entry.memberVectors?.[index];
        if (vec) vectors.set(embeddingCacheKey(member), vec);
    });
    const cluster = prepareStoryFeatures(toRankingCluster(article, destination, member =>
        vectors.get(embeddingCacheKey(member)) || null), now);
    return { article, cluster, vectorChanged: !sameNoveltyInput(entry.cluster, cluster) };
}

const escapePattern = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function* filterStorySection(section, { hiddenSet, readSet, keywords, searchQuery }, now = section.now) {
    const { entries, destination, mode } = section;
    const model = mode === 'legacy' ? null : loadModel();
    const selected = new Array(entries.length), changed = [];
    const blocked = keywords.length ? new RegExp(keywords.map(escapePattern).join('|'), 'u') : null;
    const matches = VietnameseText.searchMatcher(searchQuery);
    let removed = 0, edited = 0;
    for (let index = 0; index < entries.length; index++) {
        const entry = entries[index];
        yield 'filterRankedStory';
        if (blocked && entry.texts[0].some(text => blocked.test(text))) { removed++; continue; }
        const keep = [];
        entry.memberKeys.forEach((keys, member) => {
            if (!hasState(hiddenSet, keys) && (!member || !blocked || !entry.texts[member].some(text => blocked.test(text)))) keep.push(member);
        });
        if (!keep.length || (readSet.size && keep.every(member => hasState(readSet, entry.memberKeys[member])))) {
            removed++;
            continue;
        }
        const modified = keep.length !== entry.memberKeys.length;
        const row = modified ? withMemberSubset(entry, loadArticle(section, index), keep, destination, now, model) : entry;
        if (matches) {
            const article = row.article || loadArticle(section, index);
            if (!matches(article.title) && !matches(article.feedTitle) && !matches(article.content) &&
                !article.relatedArticles?.some(related => matches(related.title) || matches(related.feedTitle))) {
                removed++;
                continue;
            }
        }
        selected[index] = row;
        if (modified) edited++;
        if (row.vectorChanged) changed.push(index);
    }
    if (!removed && !edited && now === section.now) return { section, selected: entries, order: section.order };
    for (let index = 0; index < selected.length; index++) {
        const row = selected[index];
        if (!row) continue;
        if (model) {
            const base = entries[index];
            const novelty = (removed || changed.length) && row.cluster._vec
                ? yield* storyViewNovelty(section, selected, changed, index) : base.novelty;
            const needsScore = now !== section.now || row !== base ||
                novelty.nov_sim !== base.novelty.nov_sim || novelty.n_dups !== base.novelty.n_dups;
            if (needsScore) {
                if (row === base && now === section.now && row.noveltyScoreTail) {
                    selected[index] = { ...row, score: rescoreStoryNovelty(row.score, row.noveltyScoreTail, novelty, now, model) };
                    continue;
                }
                const cluster = row !== base ? row.cluster : prepareStoryFeatures(toRankingCluster(loadArticle(section, index),
                    destination, () => null), now);
                // The base vector was normalized from the original members.
                // Reuse it with the original tightness when novelty alone changes.
                if (row === base) {
                    cluster._vec = base.cluster._vec;
                    cluster._sf.tight = base.tight;
                    cluster._sf.hasvec = Number(Boolean(cluster._vec));
                }
                selected[index] = { ...row, score: scorePreparedStory(cluster, novelty, now, model) };
            }
        } else if (now !== section.now && row === entries[index]) {
            selected[index] = { ...row, fields: legacyFields(loadArticle(section, index), sectionFilter(destination), now) };
        }
        yield 'scoreFilteredStory';
    }
    return { section, selected, order: orderStories(selected, mode) };
}

const loadArticle = (section, index) => section.entries[index].article || section.loadArticle(index);

export function storyViewPage(view, start, limit, unavailable) {
    return view.order.slice(start, start + limit).map(index => {
        const row = view.selected[index];
        const article = row.article || loadArticle(view.section, index);
        return markUnavailableSmartSources(rankedStoryCard(row, article), unavailable);
    });
}

const storyFields = (row, article) => row.fields || classicStoryFields(article, row.score, Boolean(row.cluster._vec));
export const rankedStoryCard = (row, article = row.article) => ({ ...article, ...storyFields(row, article) });

export function persistedStoryView(view) {
    const updates = new Map();
    for (const index of view.order) {
        const row = view.selected[index];
        const base = view.section.entries[index];
        if (row !== base) {
            const article = row.article || loadArticle(view.section, index);
            updates.set(index, { article: row.article, fields: storyFields(row, article) });
        }
    }
    return { order: Int32Array.from(view.order), updates };
}

// Group only the unscoped route by the same first-seen feed order as scoreStories.
export function allStorySections(all, byDestination, mode) {
    if (mode === 'legacy') {
        byDestination.set('', all);
        return [''];
    }
    const groups = new Map();
    for (const article of all) {
        const feed = sectionOf(article);
        if (!groups.has(feed)) groups.set(feed, []);
        groups.get(feed).push(article);
    }
    return [...groups].map(([feed, articles]) => {
        const regular = byDestination.get(feed);
        if (regular?.length === articles.length && regular.every((article, i) => article === articles[i])) return feed;
        const key = `all:${feed}`;
        byDestination.set(key, articles);
        return key;
    });
}
