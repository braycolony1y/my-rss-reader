import { canonicalSmartCategory } from '../utils/smart-destinations.js';
import { cleanStoredCluster, buildCluster } from '../smart/clustering/cluster.js';
import { storyMembers } from '../articles/story-ranking.js';
import { hasArticleState, NormalizedSet, normalizeStateUrl } from '../utils/article-utils.js';

function isInvestingSmartArticle(article) {
    if (!article) return false;
    const text = [
        article.link,
        article.feedUrl,
        article.url,
        article.feedTitle,
        article.sourceName,
        article.source,
        ...(Array.isArray(article.sources) ? article.sources : [])
    ].filter(Boolean).join(' ').toLowerCase();
    return text.includes('investing.com');
}

// TOP_STORIES_GLOBAL_CANONICAL_V1
function smartTechRegion(article) {
    const region = String(article?.region || '').toLowerCase();

    if (region === 'vietnam') return 'vietnam';

    if (['foreign', 'world', 'global'].includes(region)) {
        return 'global';
    }

    // Older stored records may not have region populated.
    return /^vi(?:-|$)/i.test(String(article?.language || ''))
        ? 'vietnam'
        : 'global';
}

function smartArticleMatchesSection(
    article,
    filterValue,
    smartRegion = 'global'
) {
    if (!filterValue) return true;

    const category =
        canonicalSmartCategory(
            article?.smartCategory
        );

    if (filterValue === 'news') {
        return category === `news_${smartRegion}`;
    }

    if (filterValue === 'finance') {
        return category === `finance_${smartRegion}`;
    }

    if (filterValue === 'tech') {
        return (
            category === 'tech' &&
            !isInvestingSmartArticle(article) &&
            smartTechRegion(article) === smartRegion
        );
    }

    return (
        category ===
        canonicalSmartCategory(filterValue)
    );
}

export function* buildSmartApiView(
    rawClusters,
    filterValue,
    smartRegion = 'global'
) {
    const clusters = [];
    for (const storedArticle of rawClusters) {
        yield 'prepareStoredStory';
        if (storedArticle.smartCategory && !smartArticleMatchesSection(storedArticle, filterValue, smartRegion)) continue;
        const cleaned = cleanStoredCluster((storedArticle.isCluster || storedArticle.clusterId) ? { ...storedArticle, isCluster: true } : buildCluster([storedArticle]));
        if (
            !cleaned ||
            !smartArticleMatchesSection(
                cleaned,
                filterValue,
                smartRegion
            )
        ) continue;

        let article = cleaned;
        if (filterValue === 'tech' && Array.isArray(cleaned.relatedArticles)) {
            const cleanRelated = cleaned.relatedArticles.filter(
                related =>
                    smartArticleMatchesSection(
                        related,
                        'tech',
                        smartRegion
                    )
            );
            if (cleanRelated.length !== cleaned.relatedArticles.length) {
                const sources = [...new Set([cleaned.feedTitle, ...cleanRelated.map(related => related.feedTitle)].filter(Boolean))];
                article = {
                    ...cleaned,
                    relatedArticles: cleanRelated,
                    clusterCount: cleanRelated.length + 1,
                    sourceCount: sources.length,
                    sources
                };
            }
        }

        clusters.push(article);
    }

    return clusters;
}

export function* collectStoryCandidates(clusters, rawArticles) {
    const represented = new NormalizedSet();
    for (const article of clusters) {
        for (const member of storyMembers(article)) {
            if (member.link) represented.add(normalizeStateUrl(member.link));
            if (member.originalLink) represented.add(normalizeStateUrl(member.originalLink));
            yield 'indexPublishedStoryMember';
        }
    }
    const unclustered = [];
    for (const article of rawArticles) {
        if (!hasArticleState(represented, article)) unclustered.push(article);
        yield 'findUnclusteredStory';
    }
    return [...clusters, ...unclustered];
}

export function* storyDestinations(raw) {
    const all = yield* buildSmartApiView(raw, '');
    const byDestination = new Map();
    for (const article of all) {
        const category = canonicalSmartCategory(article.smartCategory);
        const destination = category === 'tech' ? `tech_${smartTechRegion(article)}` : category;
        if (category === 'tech') continue;
        if (!byDestination.has(destination)) byDestination.set(destination, []);
        byDestination.get(destination).push(article);
        yield 'groupStoredStories';
    }
    for (const region of ['global', 'vietnam']) {
        byDestination.set(`tech_${region}`, yield* buildSmartApiView(raw, 'tech', region));
    }
    return { all, byDestination };
}
