// Adapter between the Classic Smart view (clusters of stored articles) and the pure ranker.
import { publisherId, storyMembers, storyText } from '../articles/story-ranking.js';
import { canonicalSmartCategory, techRegionOf } from '../utils/smart-destinations.js';
import { FEEDS } from './features.js';
import { LABEL_THRESHOLDS } from './config.js';
import { scoreStorySteps } from './score.js';
import { isAggregator, resolveAggregatorPublisher } from './outlets.js';
import { runSynchronously, runYielding } from '../utils/yield-budget.js';

const HOUR = 3600000;
const headlineKey = a => storyText(a.title || a.link).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Section id (one of FEEDS) of a story; `destination` is the requested section when known. */
export function sectionOf(article, destination = '') {
  if (FEEDS.includes(destination)) return destination;
  const category = canonicalSmartCategory(article.smartCategory);
  if (FEEDS.includes(category)) return category;
  if (category === 'tech') return `tech_${techRegionOf(article) || 'global'}`;
  const region = article.region === 'vietnam' || /^vi(?:-|$)/i.test(String(article.language || '')) ? 'vietnam' : 'global';
  return ['news', 'finance'].includes(category) ? `${category}_${region}` : `news_${region}`;
}

/** Ranker input for one story. Reprints of one headline never renew the story's freshness (as in rankStory). */
export function toRankingCluster(article, destination, vectorOf = () => null) {
  const members = storyMembers(article);
  const earliest = new Map();
  const mapped = members.map(a => {
    const t = a.publicationTimeReliable === false ? 0 : Date.parse(a.pubDate) || 0;
    const key = headlineKey(a);
    if (!earliest.has(key) || t < earliest.get(key)) earliest.set(key, t);
    const domain = publisherId(a);
    // Aggregator items (Google News ...) carry the real publisher so they count as outlets of the hot floor.
    const outlet = isAggregator(domain) ? resolveAggregatorPublisher(a) : null;
    return { title: a.title || '', content: a.content || a.description || a.summary || '', domain, ...(outlet ? { outlet } : {}), sw: Number(a.sourceWeight) || 1, t, vec: vectorOf(a) };
  });
  const latestT = Math.max(0, ...earliest.values());
  return { id: article.clusterId || article.link, feed: sectionOf(article, destination), latestT, members: mapped };
}

/** Display scale 1..10 kept from the legacy hotness so the card and saved clients are unchanged. */
export const displayHotness = score => Math.round(Math.max(1, Math.min(10, 10 * score)) * 10) / 10;

/**
 * Label for a ranked story: Breaking (tier 2 floor story, whatever its score, or a
 * fresh story at the top ~2-3% of scores), Hot (tier 1 floor story or top ~8-10% of scores; see LABEL_THRESHOLDS), Widely reported (many outlets, solid score), else ''.
 */
export function hotnessLabel({ tier = 0, hot = false, hotness = 1, sourceCount = 1, fresh = 0 } = {}) {
  if (tier >= 2) return 'Breaking';
  if (fresh >= LABEL_THRESHOLDS.breakingMinFresh && hotness >= LABEL_THRESHOLDS.breaking) return 'Breaking';
  if (tier >= 1 || hot || hotness >= LABEL_THRESHOLDS.hot) return 'Hot';
  if (sourceCount >= 6 && hotness >= 5) return 'Widely reported';
  return '';
}

export function classicStoryFields(article, r, hasVector) {
  const members = storyMembers(article);
  const hotness = displayHotness(r.score);
  const sourceCount = new Set(members.map(publisherId)).size;
  const updatedAt = new Date(Math.max(0, ...members.map(a => Date.parse(a.pubDate) || 0))).toISOString();
  const ranking = { score: hotness, model: 'nonai-ranker-v1', independentSources: sourceCount, distinctOutlets: r.outlets, updatedAt, tier: r.tier, hot: r.hot, hotOutlets: r.hotOutlets, routine: r.routine,
    signals: { pElig: r.pElig, pTop: r.pTop, qHat: r.qHat, freshness: r.fresh, e5: hasVector } };
  return { ranking, hotness, sourceCount, hotnessLabel: hotnessLabel({ tier: r.tier, hotness, sourceCount, fresh: r.fresh }) };
}

/**
 * Rank the stories of a Classic view with the deterministic ranker.
 * @param {object[]} articles stories (cluster head article + relatedArticles)
 * @param {object} [options] { destination, now, vectorOf(article)->Float32Array|null, history }
 * @returns stories sorted best first, each with ranking, hotness, hotnessLabel and sourceCount
 */
function* rankClassicStorySteps(articles, { destination = '', now = Date.now(), vectorOf = () => null, scorer } = {}) {
  const clusters = [], byId = new Map();
  for (const article of articles) {
    const cluster = toRankingCluster(article, destination, vectorOf);
    clusters.push(cluster);
    byId.set(cluster.id, { article, cluster });
    yield 'prepareClassicStory';
  }
  const { ranked } = scorer ? scorer(clusters, { now }) : yield* scoreStorySteps(clusters, { now });
  const out = [];
  for (const r of ranked) {
    const { article, cluster } = byId.get(r.id);
    out.push({ ...article, ...classicStoryFields(article, r, cluster.members.some(m => m.vec)) });
    yield 'buildRankedStory';
  }
  return out;
}

export function rankClassicStories(articles, options) {
  return runSynchronously(rankClassicStorySteps(articles, options));
}

export function rankClassicStoriesAsync(articles, options) {
  return runYielding(rankClassicStorySteps(articles, options));
}
