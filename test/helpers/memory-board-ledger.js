export function addMemoryBoardLedger(db, values) {
    const key = 'cacheIdentityLedger';
    const select = (value, ids) => Object.fromEntries(ids.filter(id => Object.hasOwn(value, id)).map(id => [id, value[id]]));
    return Object.assign(db, {
        async getChildEntries(parent, ids, { fields = [], children = [] } = {}) {
            const ledger = values[parent];
            if (!ledger) return null;
            return structuredClone({
                fields: select(ledger, fields),
                children: Object.fromEntries(children.map(field => [field, select(ledger[field] || {}, ids)]))
            });
        },
        async patchChildEntries(parent, patches, { fields, writes, ...options }) {
            const ledger = { ...values[parent], ...fields };
            for (const [field, { upsert, remove = [] }] of Object.entries(patches)) {
                ledger[field] = { ...ledger[field], ...structuredClone(upsert) };
                for (const id of remove) delete ledger[field][id];
            }
            if (Object.keys(writes).length) await db.putMany(writes, options);
            values[parent] = ledger;
        },
        async getCacheLedgerPending() {
            return structuredClone(Object.values(values[key]?.articles || {}).map(entry => entry.pending).filter(Boolean));
        },
        async getExpiredCacheDismissals(time) {
            return Object.entries(values[key]?.dismissals || {}).filter(([, entry]) => entry.expires_at <= time).map(([id]) => id);
        }
    });
}
