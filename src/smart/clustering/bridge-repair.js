import { createHash } from 'node:crypto';
import { getArticleId } from '../articles/identity.js';
import { canonicalSourceIdentity } from '../sources/identity.js';
import { batchStopTokenKey } from '../text/normalize.js';
import { runYielding } from '../../utils/yield-budget.js';
import { getEventEvidence } from './event-evidence.js';
import { validatePartitionSteps } from './partition-validation.js';
import { coverageSupport, RESOLVER_CONFIG } from './resolver.js';

const MAX_ARTICLES = RESOLVER_CONFIG.maxClusterArticles;
const checkedCoverage = new Set();
export const eligibleCoverageSize = size => size >= 5 && size <= MAX_ARTICLES;

function connectedParts(members, links, excluded) {
  const remaining = new Set(members);
  remaining.delete(excluded);
  const parts = [];
  for (const first of remaining) {
    const part = [first];
    remaining.delete(first);
    for (const article of part) {
      for (const neighbor of links[article].keys()) {
        if (remaining.delete(neighbor)) part.push(neighbor);
      }
    }
    parts.push(part);
  }
  return parts;
}

const embeddedVector = article => article._vec;

export function* splitCoverageBridgeSteps(articles, vectorOf = embeddedVector) {
  if (!eligibleCoverageSize(articles.length)) return null;
  const vectors = new Map(articles.map(article => [article, vectorOf(article)]));
  const dimension = vectors.get(articles[0])?.length;
  if (!dimension || [...vectors.values()].some(vector => vector?.length !== dimension)) return null;

  const ordered = [...articles].sort((a, b) => getArticleId(a).localeCompare(getArticleId(b)));
  const key = ordered.every(article => article.contentHash) && createHash('sha256').update(JSON.stringify([
    dimension, batchStopTokenKey(), ordered.map(article => [
      article.link, article.contentHash, article.title, article.pubDate, article.language, article.eventDate, canonicalSourceIdentity(article),
      article.content?.slice(0, 1500), article.description, article.summary
    ])
  ])).digest('hex');
  if (key && checkedCoverage.has(key)) return null;
  const result = yield* findCoverageSplit(ordered, articles, vectors, vectorOf);
  if (key && !result) {
    if (checkedCoverage.size >= 2048) checkedCoverage.delete(checkedCoverage.values().next().value);
    checkedCoverage.add(key);
  }
  return result;
}

function* findCoverageSplit(ordered, articles, vectors, vectorOf) {
  const links = ordered.map(() => new Map());
  const pairOptions = { tolerant: true, vectorOf: article => vectors.get(article) };
  for (let i = 0; i < ordered.length; i++) {
    for (let j = i + 1; j < ordered.length; j++) {
      const support = coverageSupport(ordered[i], ordered[j], pairOptions);
      if (support) {
        links[i].set(j, support);
        links[j].set(i, support);
      }
      yield 'scoreStoredCoverage';
    }
  }

  const all = ordered.map((_, index) => index);
  // Disconnected legacy coverage has no evidenced bridge to repair.
  if (connectedParts(all, links).length !== 1) return null;
  const groups = [all];
  for (let index = 0; index < groups.length; index++) {
    const members = groups[index];
    if (members.length < 5) continue;
    for (const bridge of members) {
      yield 'findCoverageBridge';
      if (links[bridge].size < 2) continue;
      const parts = connectedParts(members, links, bridge);
      if (parts.length < 2 || parts.some(part => part.length < 2)) continue;
      // Require event evidence from the bridge into each independently
      // covered branch before changing an already published story.
      if (parts.some(part =>
        new Set(part.map(index => canonicalSourceIdentity(ordered[index])).filter(Boolean)).size < 2 ||
        !part.some(index => links[bridge].has(index) && getEventEvidence(ordered[bridge], ordered[index]).score >= 3)
      )) continue;
      const ranked = parts.map(part => ({
        part,
        best: Math.max(...part.map(article => links[bridge].get(article) || 0)),
        count: part.filter(article => links[bridge].has(article)).length
      })).sort((a, b) => b.best - a.best || b.count - a.count || b.part.length - a.part.length || a.part[0] - b.part[0]);
      ranked[0].part.push(bridge);
      groups.splice(index, 1, ...parts);
      index--;
      break;
    }
  }
  if (groups.length === 1) return null;
  const partition = { clusters: groups.map(part => ({ articleIds: part.map(index => getArticleId(ordered[index])) })) };
  const withVectors = vectorOf === embeddedVector ? ordered : ordered.map(article => ({ ...article, _vec: vectors.get(article) }));
  if (!(yield* validatePartitionSteps(partition, withVectors))) return null;
  const owner = new Map();
  for (const part of groups) {
    const group = [];
    for (const index of part) owner.set(ordered[index], group);
  }
  // Preserve the input order, including the stored head at the front.
  const result = new Set();
  for (const article of articles) {
    const group = owner.get(article);
    group.push(article);
    result.add(group);
  }
  return [...result];
}

export const splitCoverageBridge = (articles, yielder) => runYielding(splitCoverageBridgeSteps(articles), yielder);
