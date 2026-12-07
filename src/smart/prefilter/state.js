import { systemLogMetadata } from './log-metadata.js';
import { articleIdentity } from './identity.js';
import { retiredReason, retireSavedReasons } from './retired-reasons.js';
import { FILTER_VERSION, FILTER_STATE_KEY, SECTIONS, prefilterEnabled, evaluatePolicy } from './policy.js';
import { stringifyArrayParts } from '../persistence/stringify-chunked.js';
import { createYielder } from '../../utils/yield-budget.js';

const stores = new WeakMap();
const loadingStores = new WeakMap();
const metricSeen = new WeakMap();
const readBindings = new WeakMap();
// A process has one production DB. Records are also stamped onto derived
// candidates for worker transport/snapshots; this index synchronizes returned
// worker copies with the original candidates without reevaluating rules.
const live = new Map();
const MAX_RECORDS = 20000;
const MAX_AGE = 30 * 86400000;
const valid = decision => decision?.filterVersion === FILTER_VERSION && !retiredReason(decision.reasonCode);
export function capturePrefilterDecisions() {
  if (!prefilterEnabled()) return;
  const records = new Map();
  // Source work can add or replace sections in an existing decisions object.
  for (const [key, decisions] of live) records.set(key, { ...decisions });
  return records;
}
export function decisionsFor(article, records = live) {
  if (!prefilterEnabled()) return {};
  if (article.smartTopPrefilterKey) return records.get(article.smartTopPrefilterKey) || article.smartTopPrefilter || {};
  if (!records.size) return article.smartTopPrefilter || {};
  // Old published objects may predate the metadata stamp. Bind their EXACT
  // revision once; this is a state lookup, never a rule or similarity check.
  let binding = readBindings.get(article);
  if (!binding || binding.title !== article.title || binding.content !== article.content || binding.link !== article.link || binding.description !== article.description || binding.summary !== article.summary) {
    binding = { key: articleIdentity(article).key, title: article.title, content: article.content, link: article.link, description:article.description, summary:article.summary };
    readBindings.set(article, binding);
  }
  return records.get(binding.key) || article.smartTopPrefilter || {};
}
export function terminalExcluded(article, section, records) {
  const d = decisionsFor(article, records)[section];
  return valid(d) && d.section === section && d.status === 'exclude' && d.final === true;
}
export function filterDestinations(article, destinations) {
  return destinations.filter(section => !terminalExcluded(article, section));
}
export function fullyExcluded(article, records) {
  const sections = article.smartTopPrefilterSections;
  return prefilterEnabled() && Array.isArray(sections) && sections.length > 0 && sections.every(section => terminalExcluded(article, section, records));
}
export function stampDecisions(article, records) {
  if (prefilterEnabled() && article.smartTopPrefilterKey) article.smartTopPrefilter = decisionsFor(article, records);
  return article;
}

export async function getPrefilterStore(db, metrics = null, yielder = createYielder()) {
  if (!stores.has(db)) {
    if (!loadingStores.has(db)) loadingStores.set(db, loadPrefilterStore(db, yielder));
    try { await loadingStores.get(db); } finally { loadingStores.delete(db); }
  }
  const store = stores.get(db);
  return metrics ? { store, metrics, persist: store.persist } : store;
}

async function loadPrefilterStore(db, yielder) {
  let stored = await db.get(FILTER_STATE_KEY, { type: 'json', chunked: 'records' });
  yielder.reset();
  if (typeof stored === 'string') { try { stored = JSON.parse(stored); } catch { stored = {}; } }
  const records = new Map();
  const index = new Map();
  const store = { records, index, dirty: false, revision: 0, pendingWrite: Promise.resolve(), persist: (budget = createYielder()) => {
    const write = store.pendingWrite.then(async () => {
      if (!store.dirty) return;
      budget.reset();
      let revision, parts;
      // Record objects can change while serialization yields. Retry before writing a mixed revision.
      do {
        revision = store.revision;
        parts = await stringifyArrayParts([...records.values()].slice(-MAX_RECORDS), budget);
      } while (store.revision !== revision);
      budget.observe('encodePrefilterState');
      try {
        if (db.putSmartPrefilter) await db.putSmartPrefilter(FILTER_VERSION, parts);
        else {
          parts.unshift(`{"filterVersion":${JSON.stringify(FILTER_VERSION)},"records":`);
          parts.push('}');
          if (db.putJsonParts) await db.putJsonParts(FILTER_STATE_KEY, parts);
          else await db.put(FILTER_STATE_KEY, parts.join(''));
        }
      } finally {
        budget.reset();
      }
      if (store.revision === revision) store.dirty = false;
    });
    store.pendingWrite = write.catch(() => {});
    return write;
  } };
  const addIndex = (record, publish = true) => {
    for (const [, key] of record.identity.keys) {
      for (const section of SECTIONS) {
        const decision = record.decisions[section];
        if (valid(decision) && decision.status === 'exclude' && decision.final) index.set(`${section}:${key}:${record.identity.revision}`, record);
      }
    }
    if (publish) live.set(record.identity.key, record.decisions);
  };
  store.addIndex = addIndex;
  if (stored?.filterVersion === FILTER_VERSION) {
    if ((stored.records || []).length > MAX_RECORDS) { store.dirty = true; store.revision++; }
    for (const record of (stored.records || []).slice(-MAX_RECORDS)) {
      if (!record?.identity?.key || Date.now() - record.updatedAt > MAX_AGE) {
        store.dirty = true;
        store.revision++;
      } else {
        if (retireSavedReasons(record)) { store.dirty = true; store.revision++; }
        records.set(record.identity.key, record);
        addIndex(record, false);
      }
      const pause = yielder.maybeYield('indexPrefilterRecords');
      if (pause) await pause;
    }
  }
  // Publish the fully loaded decision index together.
  for (const [key, record] of records) live.set(key, record.decisions);
  yielder.observe('indexPrefilterRecords');
  stores.set(db, store);
  await store.persist(yielder);
  return store;
}
const count = (metrics, key) => { if (metrics) metrics[key] = (metrics[key] || 0) + 1; };
function saveDecision(store, metrics, article, identity, section, result, source, stage, reusedFrom = null) {
  let record = store.records.get(identity.key);
  if (!record) {
    record = { identity, decisions: {}, updatedAt: Date.now() };
    store.records.set(identity.key, record);
  }
  const old = record.decisions[section];
  if (valid(old) && old.final && old.status === 'exclude') return old;
  const decision = { ...systemLogMetadata(article, stage), ...result, section, policyScope: section, filterVersion: FILTER_VERSION,
    evaluatedAt: new Date().toISOString(), decisionSource: source,
    decisionId: `${identity.key}:${section}:${FILTER_VERSION}`, reusedFrom };
  record.decisions[section] = decision;
  record.updatedAt = Date.now();
  article.smartTopPrefilter = record.decisions;
  store.addIndex(record);
  store.dirty = true;
  store.revision++;
  if (decision.status === 'exclude' && decision.final) {
    count(metrics, `${section}_${source.startsWith('reused_') ? 'reused' : source}_exclusions`);
    if (metrics) {
      metrics.prefilterExcludedByReason ||= {};
      metrics.prefilterExcludedByReason[decision.reasonCode] = (metrics.prefilterExcludedByReason[decision.reasonCode] || 0) + 1;
    }
    console.log('[smart-top-filter]', JSON.stringify({ event: 'smart_top_prefilter', timestamp: decision.evaluatedAt,
      articleId: article.articleKey || article.guid || article.id || null, url: identity.url, title: article.title,
      source: article.feedTitle, feed: article.feedUrl, stage, ...decision }));
  } else if (process.env.SMART_TOP_VN_PREFILTER_DEBUG === 'true') {
    console.log('[smart-top-filter]', JSON.stringify({ title: article.title, stage, ...decision }));
  }
  return decision;
}

export function evaluateCandidate(run, article, sections, evaluator = evaluatePolicy, stage = 'pre_embedding') {
  const { store = run, metrics } = run;
  if (!prefilterEnabled()) return article;
  const applicable = sections.filter(section => SECTIONS.includes(section));
  if (!applicable.length) return article;
  // Only derived candidate metadata is changed; raw RSS stores remain untouched.
  const identity = articleIdentity(article);
  article.smartTopPrefilterKey = identity.key;
  article.smartTopPrefilterSections = sections;
  article.smartTopPrefilter = store.records.get(identity.key)?.decisions || {};
  live.set(identity.key, article.smartTopPrefilter);
  for (const section of applicable) {
    let firstEncounter = true;
    if (metrics) {
      let seen = metricSeen.get(metrics);
      if (!seen) { seen = new Set(); metricSeen.set(metrics, seen); }
      const key = `${identity.key}:${section}`;
      firstEncounter = !seen.has(key);
      seen.add(key);
      if (firstEncounter) count(metrics, `${section}_candidates_seen`);
    }
    const existing = decisionsFor(article)[section];
    if (valid(existing) && (existing.final || existing.deterministicChecked)) {
      if (firstEncounter && existing.final && existing.status === 'exclude') count(metrics, `${section}_reused_exclusions`);
      continue;
    }
    let reused;
    for (const [method, key] of identity.keys) {
      const prior = store.index.get(`${section}:${key}:${identity.revision}`);
      if (!prior) continue;
      reused = saveDecision(store, metrics, article, identity, section, prior.decisions[section], method, stage, prior.decisions[section].decisionId);
      break;
    }
    if (reused) continue;
    count(metrics, `${section}_deterministic_evaluations`);
    saveDecision(store, metrics, article, identity, section, { ...evaluator(article, section), deterministicChecked: true }, 'deterministic', stage);
  }
  // Bound in-memory history as well as the persisted cache. Evicted decisions
  // are simply unknown next time; no unbounded permanent KEEP whitelist.
  if (store.records.size > MAX_RECORDS) {
    const oldest = store.records.keys().next().value;
    const evicted = store.records.get(oldest);
    store.records.delete(oldest);
    live.delete(oldest);
    for (const [, key] of evicted.identity.keys) {
      for (const section of SECTIONS) {
        const lookup = `${section}:${key}:${evicted.identity.revision}`;
        if (store.index.get(lookup) === evicted) store.index.delete(lookup);
      }
    }
  }
  return article;
}
