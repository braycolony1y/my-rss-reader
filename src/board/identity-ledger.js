const KEY = 'cacheIdentityLedger';
const DISMISSAL_REFRESH_MS = 6 * 60 * 60 * 1000;

export function createIdentityLedger(db, retentionMs) {
    const refreshMs = Math.min(DISMISSAL_REFRESH_MS, retentionMs / 2);
    return {
        async read(ids = [], children = ['articles', 'dismissals']) {
            const result = await db.getChildEntries(KEY, ids, { fields: ['initialized_at'], children });
            return result && { ...result.fields, ...result.children };
        },
        write({ articles = {}, dismissals = {}, removeDismissals = [], initializedAt, writes = {}, maps = {}, arrays = {}, lightweight = false, foreground = false, expectedDigests }) {
            const fields = initializedAt === undefined ? {} : { initialized_at: initializedAt };
            const patches = {};
            if (initializedAt !== undefined || Object.keys(articles).length) patches.articles = { upsert: articles };
            if (initializedAt !== undefined || Object.keys(dismissals).length || removeDismissals.length) {
                patches.dismissals = { upsert: dismissals, remove: removeDismissals };
            }
            if (Object.keys(patches).length || expectedDigests || Object.keys(maps).length || Object.keys(arrays).length) {
                return db.patchChildEntries(KEY, patches, { fields, writes, maps, arrays, lightweight, foreground, expectedDigests });
            }
            if (Object.keys(writes).length) return db.putMany(writes, { lightweight });
        },
        pending: () => db.getCacheLedgerPending(),
        expired: time => db.getExpiredCacheDismissals(time),
        newIdentity: time => ({ first_seen_at: time, last_seen_at: time, auto_added: false }),
        dismissal: time => ({ last_seen_at: time, expires_at: time + retentionMs }),
        shouldRefresh: (entry, time) => !Number.isFinite(entry.last_seen_at) || time - entry.last_seen_at >= refreshMs
    };
}

export function withoutPending(entry) {
    const { pending, ...rest } = entry;
    return rest;
}
