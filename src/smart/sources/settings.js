import { SMART_SOURCES as DEFAULT_SMART_SOURCES } from '../../../smart-sources.js';
import { canonicalSmartCategory } from '../../utils/smart-destinations.js';
import { hostFromUrl, canonicalSourceUrl, sourceFetchPolicyIdentity } from './identity.js';
import { normalizeSmartSource, SMART_SOURCE_FETCH_METHODS } from './normalize.js';

function prepareSources(stored) {
  const input =
    Array.isArray(stored) &&
      stored.length
      ? stored
      : DEFAULT_SMART_SOURCES;

  const seenUrls =
    new Set();

  const identities =
    new Set();

  const sources = [];

  const identityFor =
    source =>
      [
        source.category,
        source.region,
        source.domain ||
        hostFromUrl(
          source.url
        )
      ]
        .join('|')
        .toLowerCase();

  for (
    const rawSource
    of input
  ) {
    const source =
      normalizeSmartSource(
        rawSource
      );

    const url =
      source &&
      canonicalSourceUrl(
        source.url
      );

    if (
      !source ||
      !url ||
      seenUrls.has(url)
    ) {
      continue;
    }

    seenUrls.add(url);
    identities.add(
      identityFor(source)
    );
    sources.push(source);
  }

  let defaultsAdded = 0;

  if (
    Array.isArray(stored) &&
    stored.length
  ) {
    for (
      const rawDefault
      of DEFAULT_SMART_SOURCES
    ) {
      const source =
        normalizeSmartSource(
          rawDefault
        );

      const url =
        source &&
        canonicalSourceUrl(
          source.url
        );

      const identity =
        source &&
        identityFor(source);

      if (
        !source ||
        !url ||
        seenUrls.has(url) ||
        identities.has(
          identity
        )
      ) {
        continue;
      }

      seenUrls.add(url);
      identities.add(
        identity
      );
      sources.push(source);
      defaultsAdded++;
    }
  }

  // Older data may contain the same publisher in several Smart sections
  // with different fetch policies. A strict (non-empty) policy is the only
  // unambiguous legacy user choice, so use it for every Smart copy.
  const strictPolicyByPublisher = new Map();
  for (const source of sources) {
    const publisherIdentity = sourceFetchPolicyIdentity(source);
    if (
      publisherIdentity &&
      source.fetchMethods.length &&
      !strictPolicyByPublisher.has(publisherIdentity)
    ) {
      strictPolicyByPublisher.set(publisherIdentity, [...source.fetchMethods]);
    }
  }

  let policiesSynchronized = false;
  for (const source of sources) {
    const sharedMethods = strictPolicyByPublisher.get(sourceFetchPolicyIdentity(source));
    if (
      sharedMethods &&
      JSON.stringify(source.fetchMethods) !== JSON.stringify(sharedMethods)
    ) {
      source.fetchMethods = [...sharedMethods];
      policiesSynchronized = true;
    }
  }
  return { sources: sources.length ? sources : DEFAULT_SMART_SOURCES.map(normalizeSmartSource).filter(Boolean),
    changed: Boolean(defaultsAdded || policiesSynchronized), fallback: !sources.length };
}

function applyScores(sources, scores) {
  if (!scores || typeof scores !== 'object') return sources;
  return sources.map(source => {
    const score = Number(scores[source.domain]);
    return source.domain && Number.isFinite(score) ? { ...source, weight: score } : source;
  });
}

export function storedSmartSources(stored, scores) {
  const prepared = prepareSources(stored);
  return prepared.fallback ? prepared.sources : applyScores(prepared.sources, scores);
}

export function createSmartSourceSettings({ db, getSettings }) {
  async function getSourceSettings() {
    let prepared = prepareSources(await db.get('smartSources', { type: 'json' }));
    if (prepared.changed) {
      await db.updateMany(['smartSources'], ({ smartSources }) => {
        prepared = prepareSources(smartSources);
        return prepared.changed ? { smartSources: JSON.stringify(prepared.sources) } : {};
      });
    }
    return prepared.fallback ? prepared.sources
      : applyScores(prepared.sources, await db.get('smartSourceScores', { type: 'json' }));
  }

  async function getSources(configuredSources) {
    const settings = await getSettings();
    const excluded = Array.isArray(settings.excludedCategories) ? settings.excludedCategories : [];
    return (configuredSources || await getSourceSettings()).filter(source => source.enabled !== false && !excluded.includes(source.category));
  }

  async function updateSources(change, updateFeeds) {
    const keys = ['smartSources', 'smartSourceScores'];
    if (updateFeeds) keys.push('feeds');
    let updated;
    await db.updateMany(keys, ({ smartSources, smartSourceScores, feeds }) => {
      const sourceChange = updateFeeds?.(feeds || []);
      if (updateFeeds && !sourceChange) return {};
      const prepared = prepareSources(smartSources);
      const sources = prepared.fallback ? prepared.sources : applyScores(prepared.sources, smartSourceScores);
      updated = change(sources, sourceChange?.source);
      const changedSources = updated === sources ? (prepared.changed ? prepared.sources : undefined) : updated;
      return {
        ...(changedSources ? { smartSources: JSON.stringify(changedSources) } : {}),
        ...(sourceChange ? { feeds: JSON.stringify(sourceChange.feeds) } : {})
      };
    });
    return updated;
  }

  async function addSource(input) {
    const source = normalizeSmartSource({ ...input, category: canonicalSmartCategory(input?.category), enabled: true });
    if (!source) throw new Error('Enter a valid RSS/Atom URL.');
    const key = canonicalSourceUrl(source.url);
    return updateSources(sources => {
      const identity = sourceFetchPolicyIdentity(source);
      const shared = identity && sources.find(current =>
        sourceFetchPolicyIdentity(current) === identity && current.fetchMethods.length);
      if (shared) source.fetchMethods = [...shared.fetchMethods];
      const index = sources.findIndex(current => canonicalSourceUrl(current.url) === key);
      if (index < 0) return [...sources, source];
      return sources.map((current, i) => i === index ? { ...current, ...source } : current);
    });
  }

  async function setSourceEnabled(url, enabled) {
    const key = canonicalSourceUrl(url);
    if (!key) throw new Error('Invalid Smart source URL.');
    return updateSources(sources => {
      const index = sources.findIndex(source => canonicalSourceUrl(source.url) === key);
      if (index < 0) throw new Error('Smart source not found.');
      const updated = sources.map((source, i) => i === index ? { ...source, enabled: Boolean(enabled) } : source);
      if (!updated.some(source => source.enabled !== false)) throw new Error('Smart must keep at least one enabled source.');
      return updated;
    });
  }

  function replaceFetchMethods(sources, source, fetchMethods) {
    const identity = sourceFetchPolicyIdentity(source);
    if (!identity) throw new Error('Invalid source identity.');
    const methods = Array.isArray(fetchMethods)
      ? [...new Set(fetchMethods.filter(method => SMART_SOURCE_FETCH_METHODS.has(method)))]
      : [];
    return sources.map(item => sourceFetchPolicyIdentity(item) === identity
      ? { ...item, fetchMethods: [...methods] }
      : item);
  }

  function setSourceFetchMethodsByIdentity(identity, fetchMethods = [], updateFeeds) {
    return updateSources((sources, source) => replaceFetchMethods(sources, source ?? identity, fetchMethods), updateFeeds);
  }

  async function setSourceFetchMethods(url, fetchMethods = []) {
    const key = canonicalSourceUrl(url);
    if (!key) throw new Error('Invalid Smart source URL.');
    return updateSources(sources => {
      const source = sources.find(current => canonicalSourceUrl(current.url) === key);
      if (!source) throw new Error('Smart source not found.');
      return replaceFetchMethods(sources, source, fetchMethods);
    });
  }

  function resetSources() {
    return updateSources(existing => {
      const strictPolicies = new Map();
      for (const source of existing) {
        const identity = sourceFetchPolicyIdentity(source);
        if (identity && source.fetchMethods.length && !strictPolicies.has(identity)) {
          strictPolicies.set(identity, source.fetchMethods);
        }
      }
      return DEFAULT_SMART_SOURCES
        .map(source => normalizeSmartSource({ ...source, enabled: true }))
        .filter(Boolean)
        .map(source => ({ ...source, fetchMethods: [...(strictPolicies.get(sourceFetchPolicyIdentity(source)) || source.fetchMethods)] }));
    });
  }

  return {
    getSourceSettings, getSources, addSource, setSourceEnabled,
    removeSource: url => setSourceEnabled(url, false),
    setSourceFetchMethodsByIdentity, setSourceFetchMethods, resetSources, updateSources
  };
}
