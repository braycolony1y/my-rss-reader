import { createDatabaseBatchWriter } from './batch-writer.js';
import { serializedRankingInput } from '../articles/ranking-input.js';
import {encodeStoredValue,encodeStoredSnapshot,decodeStoredValue,isSerializedValue,sameStoredValue,storedByteLength} from './stored-value.js';
import {measureDatabaseRead} from './read-timing.js';
import {CHILD_FIELDS} from './sqlite/codec.js';

// Public database access and mutation transaction boundaries. The caller owns
// persistence, locking and recovery; callers still receive the original API types.
export function createDatabaseAccess({state,withDbLock,_loadDBFromDisk,_jsonParsedCache,_parseStoredArray,_backupFeeds,_persistToDisk,STATE_KEYS}) {
    const select = (value, ids) => Object.fromEntries(ids.filter(id => Object.hasOwn(value, id)).map(id => [id, value[id]]));
    const storiesListeners = new Set();
    const storiesInputs = new Set(['smartClusters', 'smartRawArticles', 'smartClusterVersion']);
    function notifyChanged(keys) {
        if (keys.some(key => storiesInputs.has(key))) for (const listener of storiesListeners) listener();
    }
    return {
            onStoriesSourceChanged(listener) {
                storiesListeners.add(listener);
                return () => storiesListeners.delete(listener);
            },
            get: async (key, opts) => {
                if (!state.value) {
                    await withDbLock(async () => {
                        if (!state.value) state.value = await _loadDBFromDisk();
                    });
                }
                let val = state.value[key];
                if (!val) return null;
                if (opts?.fingerprint) return serializedRankingInput(val);
                if (opts?.type === 'json' && key !== 'smartClusterVersion' && isSerializedValue(val)) {
                    const cached = measureDatabaseRead(key,'lookup',()=>_jsonParsedCache.get(key, val));
                    if (cached) return opts.shared ? cached.parsed : measureDatabaseRead(key,'clone',()=>structuredClone(cached.parsed));
                    const decoded = measureDatabaseRead(key,'decode',()=>decodeStoredValue(val));
                    const parsed = measureDatabaseRead(key,'parse',()=>JSON.parse(decoded));
                    // Mutable one-off readers already own this parse. Retaining
                    // it AND cloning it doubled every background corpus read.
                    if (opts.shared) _jsonParsedCache.set(key, val, parsed);
                    return parsed;
                }
                return decodeStoredValue(val);
            },
            // The explicitly selected legacy JSON backend has no row storage.
            // Keep rollback usable through the Board service's child API.
            async getChildEntries(key, ids, { fields = [], children = [] } = {}) {
                const value = await this.get(key, { type: 'json', shared: true });
                if (!value) return null;
                return structuredClone({
                    fields: select(value, fields.filter(field => !CHILD_FIELDS[key]?.has(field))),
                    children: Object.fromEntries(children.map(field => [field, select(value[field] || {}, ids)]))
                });
            },
            async getCacheLedgerPending() {
                const ledger = await this.get('cacheIdentityLedger', { type: 'json', shared: true });
                return structuredClone(Object.values(ledger?.articles || {}).map(entry => entry?.pending).filter(Boolean));
            },
            async getExpiredCacheDismissals(now) {
                const ledger = await this.get('cacheIdentityLedger', { type: 'json', shared: true });
                return Object.entries(ledger?.dismissals || {}).filter(([, entry]) => entry?.expires_at <= now).map(([id]) => id);
            },
            patchChildEntries(key, patches, { fields = {}, writes = {}, ...options } = {}) {
                return this.updateMany([key, ...Object.keys(writes)], current => {
                    const next = { ...current[key], ...fields };
                    for (const [field, { upsert = {}, remove = [] }] of Object.entries(patches)) {
                        next[field] = { ...next[field], ...upsert };
                        for (const id of remove) delete next[field][id];
                    }
                    return { ...writes, [key]: JSON.stringify(next) };
                }, options);
            },
            put: (key, value, options = {}) => {
                value = encodeStoredValue(value);
                return withDbLock(async () => {
                if (!state.value) state.value = await _loadDBFromDisk();
                if (sameStoredValue(state.value[key], value)) return;
                const previous = state.value;
                const next = { ...previous, [key]: value };

                if (['feeds', 'articles', 'smartRawArticles', 'smartClusters', 'blockedArticleKeywords'].includes(key)) {
                    const oldItems = _parseStoredArray(previous, key) || [];
                    const newItems = _parseStoredArray(next, key);
                    if (!newItems) throw new Error(`[DB SAFETY] ${key} write is not a valid array`);
                    if (oldItems.length > 0 && newItems.length === 0 && !(key === 'blockedArticleKeywords' && options.allowLargeReduction)) {
                        throw new Error(`[DB SAFETY] Refusing to wipe ${oldItems.length} ${key}`);
                    }
                    const destructiveDrop = oldItems.length >= 20 && newItems.length < Math.ceil(oldItems.length * 0.1);
                    if (destructiveDrop && !options.allowLargeReduction) {
                        throw new Error(`[DB SAFETY] Refusing unexpected ${key} reduction from ${oldItems.length} to ${newItems.length}`);
                    }
                }

                if (key === 'feeds') {
                    const oldFeeds = _parseStoredArray(previous, key) || [];
                    const newFeeds = _parseStoredArray(next, key) || [];
                    const destructiveDrop = oldFeeds.length >= 3 && newFeeds.length < Math.ceil(oldFeeds.length * 0.5);
                    if (destructiveDrop && !options.allowLargeReduction) {
                        throw new Error(`[DB SAFETY] Refusing unexpected feed reduction from ${oldFeeds.length} to ${newFeeds.length}`);
                    }
                    await _backupFeeds(JSON.stringify(newFeeds), oldFeeds.length ? JSON.stringify(oldFeeds) : null);
                }

                state.value = next;
                try {
                    await _persistToDisk(next, previous, key, { ...options, lightweight: STATE_KEYS.has(key) });
                    _jsonParsedCache.invalidate(key, value);
                } catch (err) {
                    state.value = previous; // rollback on failure
                    throw err;
                }
                notifyChanged([key]);
                }, {keys:[key],bytes:storedByteLength(value)});
            },
            ...createDatabaseBatchWriter({state, withDbLock, _loadDBFromDisk,
                _jsonParsedCache, _parseStoredArray, _backupFeeds, _persistToDisk, notifyChanged})
    };
}
