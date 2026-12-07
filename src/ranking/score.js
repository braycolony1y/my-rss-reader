// Deterministic story ranker. No generative AI, no network, no I/O: it combines
//   - rules and lexicons (EN + VI) over headlines and leads,
//   - stored source weights,
//   - corroboration and velocity of independent outlets,
//   - existing multilingual-e5-small vectors compared with two frozen section centroids,
// through three small linear heads (see model.json), then applies the routine damper and the
// graded hot-news floor.
//
//   score = ( mix*pTop + (1-mix) * pElig * min(1, qHat/relTop) ) * (0.45 + 0.55 * exp(-ageHours/48))
import { FEEDS, HOURS, coverage, dot, feedOneHot, noveltyFeatureSteps, staticFeatures, timeFeatures } from './features.js';
import { HOT_FLOOR } from './config.js';
import { applyHotFloor, hotProfile, hotTier } from './hot-floor.js';
import { loadModel } from './model.js';
import { detectRoutine } from './routine.js';
import { runSynchronously } from '../utils/yield-budget.js';

const sigmoid = z => 1 / (1 + Math.exp(-z));
/** Features that need an e5 vector; they are neutral (z = 0) for a cluster without one. */
const E5_FEATURES = new Set(['tight', 'hasvec', 'nov_sim', 'n_dups', 'sim_top', 'sim_excl', 'sim_diff', 'sim_top_all', 'sim_excl_all']);

function centroidSims(vec, centroids, feed) {
  if (!vec || !centroids) return null;
  const section = centroids[feed] || centroids.all, all = centroids.all;
  const sim_top = dot(vec, section.top), sim_excl = dot(vec, section.excl);
  return { sim_top, sim_excl, sim_diff: sim_top - sim_excl, sim_top_all: dot(vec, all.top), sim_excl_all: dot(vec, all.excl) };
}

/**
 * Score story clusters. Each carries its own `feed`, so one call may span all sections.
 * @param {object[]} clusters { id, feed, latestT?, members:[{title, content?, domain, sw?, t, vec?}] }
 * @param {object} [opts]
 * @param {number} [opts.now]       ms epoch (default Date.now())
 * @param {object[]} [opts.history] older clusters of the same shape, used only for the 48 h novelty feature
 * @param {object} [opts.model]     defaults to the shipped model
 * @param {object|null} [opts.centroids] override the model's centroids (null = no e5 centroid features)
 * @param {object} [opts.hotFloor]  override HOT_FLOOR; pass { minOutlets: Infinity } to disable
 * @param {boolean} [opts.dedupeCorroboration] default true: syndicated and same-publisher outlets count once in the corroboration features; false = raw outlet count
 * @param {number|null} [opts.damper] override the routine damper strength (0 disables)
 * @returns {{ranked:object[], byId:Map<string,object>}} ranked: per section, floor applied, sorted; each item
 *   { id, feed, score, pElig, pTop, qHat, fresh, tier (0/1/2), hot (tier > 0), hotOutlets (distinct outlets in the best window),
 *   outlets (distinct outlets in all), routine:string[], damp }
 */
export function* scoreStorySteps(clusters, opts = {}) {
  const now = opts.now ?? Date.now(), model = opts.model ?? loadModel();
  const centroids = opts.centroids === undefined ? model.centroids : opts.centroids;
  const floorCfg = { ...HOT_FLOOR, ...(opts.hotFloor || {}) };
  // An explicit minOutlets override applies to every section.
  if (opts.hotFloor?.minOutlets !== undefined && !opts.hotFloor.sectionOverrides) floorCfg.sectionOverrides = {};
  const all = opts.history?.length ? [...opts.history, ...clusters] : clusters;
  for (const c of all) {
    prepareStoryFeatures(c, now);
    yield 'prepareStoryFeatures';
  }
  const novelty = yield* noveltyFeatureSteps(all);
  const items = [];
  for (const c of clusters) {
    items.push(scorePreparedStory(c, novelty.get(c.id), now, model, centroids, floorCfg, opts));
    yield 'scoreStory';
  }
  const byFeed = new Map();
  for (const it of items) { if (!byFeed.has(it.feed)) byFeed.set(it.feed, []); byFeed.get(it.feed).push(it); }
  const ranked = [];
  for (const list of byFeed.values()) ranked.push(...applyHotFloor(list, floorCfg));
  return { ranked, byId: new Map(items.map(it => [it.id, it])) };
}

export function prepareStoryFeatures(cluster, now) {
  if (!cluster._sf) cluster._sf = staticFeatures(cluster);
  const times = cluster.members.map(member => member.t || Infinity);
  cluster._t0 = Math.min(...times, cluster.latestT ?? Infinity);
  if (!Number.isFinite(cluster._t0)) cluster._t0 = now;
  return cluster;
}

function finishStoryScore(item, ze, zq, zt, now, model, floorCfg) {
  const pElig = sigmoid(ze), pTop = sigmoid(zt), qHat = Math.max(0, zq);
  const score = (model.mix * pTop + (1 - model.mix) * pElig * Math.min(1, qHat / model.relTop)) * (0.45 + 0.55 * item.fresh);
  const result = { ...item, score, pElig, pTop, qHat };
  result.tier = hotTier(result, now, floorCfg);
  result.hot = result.tier > 0;
  return result;
}

const usesNovelty = name => name === 'nov_sim' || name === 'n_dups';
const standardize = (value, i, model) => ((value ?? 0) - model.mu[i]) / model.sd[i];

export function scorePreparedStory(c, novelty, now, model, centroids = model.centroids, floorCfg = HOT_FLOOR, opts = {}) {
  const routine = opts.damper === undefined ? detectRoutine(c) : detectRoutine(c, { strength: opts.damper });
  const cov = coverage(c, now);
  const tf = timeFeatures(c, now, routine.strength, opts.dedupeCorroboration === false ? cov : { ...cov, independent: cov.distinctAll });
  const cs = centroidSims(c._vec, centroids, c.feed);
  const e5 = c._vec ? { ...novelty, ...(cs || {}) } : {};
  const f = { ...c._sf, ...tf, ...feedOneHot(c), ...e5 };
  const neutral = !c._vec || !cs;   // no vector (or no centroids): e5 features contribute nothing
  const tailStart = !neutral && opts.captureNovelty ? model.names.findIndex(usesNovelty) : -1;
  let ze = model.el.b, zq = model.q.b, zt = model.tp.b;
  const tail = [];
  for (let i = 0; i < model.names.length; i++) {
    const name = model.names[i];
    const z = neutral && E5_FEATURES.has(name) ? 0 : standardize(f[name], i, model);
    if (i === tailStart) tail.push(ze, zq, zt);
    if (tail.length) tail.push(z);
    ze += model.el.w[i] * z; zq += model.q.w[i] * z; zt += model.tp.w[i] * z;
  }
  if (tail.length) opts.captureNovelty(tail);
  const fresh = Math.exp(-tf.age_h / model.freshnessHours);
  const prof = hotProfile(cov.distinct, now, floorCfg);
  const item = { id: c.id, feed: c.feed, fresh, hotOutlets: prof.count, outlets: prof.total,
    firstT: prof.firstT, lastT: prof.lastT, routine: routine.kinds, damp: routine.strength };
  return finishStoryScore(item, ze, zq, zt, now, model, floorCfg);
}

// Resume the same sequence of double-precision additions at the first
// novelty input. This avoids re-reading the card or recomputing coverage.
export function rescoreStoryNovelty(item, tail, novelty, now, model) {
  let [ze, zq, zt] = tail;
  const start = model.names.length - (tail.length - 3);
  for (let i = start; i < model.names.length; i++) {
    const name = model.names[i];
    const z = usesNovelty(name) ? standardize(novelty[name], i, model) : tail[3 + i - start];
    ze += model.el.w[i] * z; zq += model.q.w[i] * z; zt += model.tp.w[i] * z;
  }
  return finishStoryScore(item, ze, zq, zt, now, model, HOT_FLOOR);
}

export function scoreStories(clusters, opts) {
  return runSynchronously(scoreStorySteps(clusters, opts));
}

/** The contiguous top prefix with score >= mean + kappa*sd of the section (model.kappa), plus hot-floor stories. Used by the replay evaluation. */
export function topSet(ranked, { kappa = 0 } = {}) {
  const out = new Set(), byFeed = new Map();
  for (const r of ranked) { if (!byFeed.has(r.feed)) byFeed.set(r.feed, []); byFeed.get(r.feed).push(r); }
  for (const list of byFeed.values()) {
    const byScore = [...list].sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
    const n = byScore.length, mean = byScore.reduce((s, r) => s + r.score, 0) / n;
    const sd = Math.sqrt(byScore.reduce((s, r) => s + (r.score - mean) ** 2, 0) / n), bound = mean + kappa * sd;
    for (const r of byScore) { if (r.score < bound) break; out.add(r.id); }
    for (const r of list) if (r.hot) out.add(r.id);
  }
  return out;
}

export { FEEDS, HOURS };
