export function createPreferenceUpdater({ db, locked, identity, isCache }) {
    return (key, value, merge) => locked(async () => {
        let prefs;
        await db.updateMany(['userPreferences'], ({ userPreferences }) => {
            prefs = userPreferences || {};
            if (key === 'boardFolderMappings') {
                if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Folder mappings must be an object');
                const mappings = { ...prefs.boardFolderMappings };
                const known = new Set(Object.keys(mappings).map(identity));
                for (const [url, folder] of Object.entries(value)) {
                    const id = identity(url);
                    if (id && !known.has(id) && typeof folder === 'string' && folder.trim()) {
                        mappings[url] = isCache(folder) ? 'cache' : folder;
                        known.add(id);
                    }
                }
                prefs[key] = mappings;
            } else {
                prefs[key] = merge ? merge(prefs[key], value) : value;
            }
            return { userPreferences: JSON.stringify(prefs) };
        });
        return prefs;
    });
}
