import { createHash } from 'node:crypto';

export const hash = text => createHash('sha256').update(text).digest('hex');
// TODO remove after delete-ai-data: '$topStoriesPublished.articles' and '$smartProgressivePublication.clusters'
// (and the CHILD_FIELDS rows below) must keep mapping to the articles table until those collections are
// deleted, otherwise reading or archiving the existing rows would look in the wrong table.
export const ARTICLE_KEYS = new Set(['articles', 'smartRawArticles', 'smartClusters', 'smartClusteringInputs', '$topStoriesPublished.articles', '$smartProgressivePublication.clusters']);
export const CHILD_FIELDS = {
    topStoriesPublished: new Set(['articles']),
    smartProgressivePublication: new Set(['clusters']),
    cacheIdentityLedger: new Set(['articles','dismissals']),
    smartTopPrefilterState: new Set(['records']),
};
export const STATE_KEYS = new Set(['readStates', 'savedStates', 'hiddenStates', 'recentReadAt']);
export const CRITICAL_ARRAYS = new Set(['feeds', 'articles', 'smartRawArticles', 'smartClusters', 'blockedArticleKeywords']);
export const SMART_PREFILTER_RECORDS = '$smartTopPrefilterState.records';
export const SMART_GENERATION_ARRAYS = new Set(['smartClusters', 'smartRawArticles', 'smartClusteringInputs', 'smartCandidateLinks', SMART_PREFILTER_RECORDS]);
export const SMART_GENERATIONS = new Set([...SMART_GENERATION_ARRAYS, 'smartTopPrefilterState']);
export const SMART_GENERATION_PREFIX = '$smart-generation:';
export function generationCollection(key) {
    return key.startsWith(SMART_GENERATION_PREFIX) ? key.split(':')[1] : key;
}
export function describe(key, value) {
    let decoded = value, encoding = 'native';
    if (typeof value === 'string') {
        try { decoded = JSON.parse(value); encoding = 'json'; }
        catch {
            if(CRITICAL_ARRAYS.has(key))throw Error(`[DB SAFETY] ${key} write is not a valid array`);
            return { encoding: 'native', shape: 'scalar', decoded: value };
        }
    }
    const shape = Array.isArray(decoded) ? 'array' : decoded && typeof decoded === 'object' ? 'object' : 'scalar';
    if (CRITICAL_ARRAYS.has(key) && shape !== 'array') throw Error(`[DB SAFETY] ${key} write is not a valid array`);
    return { encoding, shape, decoded };
}
export function tableFor(key) {
    key = generationCollection(key);
    if (key === 'feeds' || key === 'smartSources') return 'feeds';
    if (ARTICLE_KEYS.has(key)) return 'articles';
    if (STATE_KEYS.has(key)) return 'reading_states';
    if (key === 'boardStates' || key === 'cacheMembers' || key === 'cacheAutoRules') return 'boards';
    if (key === 'userPreferences') return 'preferences';
    return 'metadata_entries';
}
export function rowIdentity(value, index, seen) {
    const base = value && typeof value === 'object'
        ? String(value.articleKey ?? value.clusterId ?? value.id ?? value.link ?? value.url ?? index)
        : JSON.stringify(value);
    const count = seen.get(base) || 0; seen.set(base, count + 1);
    return JSON.stringify([base, count]);
}
