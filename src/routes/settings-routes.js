import { readMany } from '../database/read-many.js';
import { authMiddleware } from '../middleware/auth.js';
import { normalizeStateUrl } from '../utils/article-utils.js';
import { publishAppEvent } from '../events.js';
import { cleanGoogleNewsDestination, googleNewsArticleId } from '../articles/google-news-decode.js';

const ARTICLE_STATE_LIMIT = 2000;

async function articleStateAliases(db, links) {
    const wrappers = links.map(normalizeStateUrl).filter(link => googleNewsArticleId(link));
    if (!wrappers.length) return new Map();
    const mappings = db.getEntries
        ? await db.getEntries('googleNewsUrlCache', [...new Set(wrappers)])
        : await db.get('googleNewsUrlCache', { type: 'json' });
    return aliasesFromMappings(links, mappings);
}

function aliasesFromMappings(links, mappings) {
    const stateLinks = new Set(links.map(normalizeStateUrl));
    const aliases = new Map();
    for (const wrapper of stateLinks) {
        if (!googleNewsArticleId(wrapper)) continue;
        const mapping = mappings?.[wrapper];
        if (mapping?.permanentFailure) continue;
        const stored = mapping?.resolvedUrl;
        const canonical = cleanGoogleNewsDestination(stored);
        if (!canonical) continue;
        const destination = [stored, canonical].map(normalizeStateUrl).find(link => stateLinks.has(link));
        if (destination) aliases.set(wrapper, destination);
    }
    return aliases;
}

function capArticleStates(links, mappings) {
    if (links.length <= ARTICLE_STATE_LIMIT) return links;
    const aliases = aliasesFromMappings(links, mappings);
    const identity = value => {
        const link = normalizeStateUrl(value);
        return aliases.get(link) || link;
    };
    const keep = new Set();
    for (let i = links.length - 1; i >= 0 && keep.size < ARTICLE_STATE_LIMIT; i--) keep.add(identity(links[i]));
    return links.filter(link => keep.has(identity(link)));
}

async function updateArticleStates(db, list, links, bumpLinks, bumpDuplicates, change) {
    const bumps = bumpLinks ? ['savedStates', 'boardStates'] : [];
    const keys = [list, ...bumps, 'googleNewsUrlCache'];
    let state;
    await db.updateMany(keys, current => {
        state = capArticleStates(change(current[list] || []), current.googleNewsUrlCache);
        const writes = { [list]: JSON.stringify(state) };
        for (const key of bumps) {
            const items = current[key] || [];
            const matches = items.filter(link => bumpLinks.has(link));
            if (matches.length) writes[key] = JSON.stringify([
                ...items.filter(link => !bumpLinks.has(link)),
                ...(bumpDuplicates ? matches : matches.slice(0, 1))
            ]);
        }
        return writes;
    }, {
        readProjections: { googleNewsUrlCache: { stateList: list, links, limit: ARTICLE_STATE_LIMIT } }
    });
    return state;
}

function parseVozReadCursor(value) {
    if (value == null) return null;
    try {
        const parsed = typeof value === 'string' && value.trim().startsWith('{')
            ? JSON.parse(value)
            : { index: Number(value) || 0 };
        const index = Number(parsed?.index) || 0;
        const absId = Number(parsed?.absId) || 0;
        const page = Number(parsed?.page) || 0;
        return { raw: value, index, absId, page };
    } catch {
        return null;
    }
}

function newerVozReadCursor(currentValue, incomingValue) {
    const current = parseVozReadCursor(currentValue);
    const incoming = parseVozReadCursor(incomingValue);
    if (!current) return incomingValue;
    if (!incoming) return currentValue;
    // Permanent XenForo post IDs are the strongest monotonic anchor. Fall
    // back to the visible post index for legacy entries without absId.
    if (current.absId && incoming.absId) return incoming.absId >= current.absId ? incomingValue : currentValue;
    if (incoming.index > current.index) return incomingValue;
    if (incoming.index < current.index) return currentValue;
    return incoming.page >= current.page ? incomingValue : currentValue;
}

export function registerSettingsRoutes({
    app,
    boardCache,
    env,
} = {}) {
    let stateWrites = Promise.resolve();
    const serializeStateWrite = handler => (req, res) => {
        const operation = stateWrites.then(() => handler(req, res));
        stateWrites = operation.catch(() => {});
        return operation;
    };

    app.get('/api/user-states', authMiddleware, async (req, res) => {
        try {
            const values=await readMany(env.RSS_DATA,['userPreferences','readStates','savedStates','boardStates',
                'hiddenStates','recentReadAt','categoryOrder'],{shared:true});
            const prefs=values.userPreferences||{};
            const hiddenStates = values.hiddenStates || [];
            const hiddenStateAliases = await articleStateAliases(env.RSS_DATA, hiddenStates);
            res.setHeader('Cache-Control', 'no-store');
            res.json({
                readStates:values.readStates||[],savedStates:values.savedStates||[],boardStates:values.boardStates||[],
                hiddenStates, hiddenStateAliases: Object.fromEntries(hiddenStateAliases),
                recentReadAt:values.recentReadAt||{},categoryOrder:values.categoryOrder||[],
                userPreferences:prefs
            });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    app.post('/api/user-preferences', authMiddleware, async (req, res) => {
        try {
            const { key, value } = req.body;
            if (!key) return res.status(400).json({ error: 'Missing key' });
            const merge = key.startsWith('voz_last_read_post_') ? newerVozReadCursor : undefined;
            const updatedPreferences = await boardCache.updatePreference(key, value, merge);
            const storedValue = updatedPreferences?.[key];
            if (key === 'boardFolderMappings') {
                await boardCache?.reconcileMembership();
                void boardCache?.tick().catch(error => console.warn('[CACHE MEMBERSHIP]', error.message));
            }

            publishAppEvent(
                'user-state-changed',
                {
                    kind: 'preference',
                    key,
                    value: storedValue
                }
            );

            res.json({ success: true, key, value: storedValue });
        } catch (error) {
            res.status(500).json({ success: false, error: error.message });
        }
    });

    app.post('/api/recently-read', authMiddleware, serializeStateWrite(async (req, res) => {
        const normLink = normalizeStateUrl(req.body?.link);
        if (!normLink) return res.status(400).json({ error: 'Missing link' });

        const at = Date.now();
        let storedAt;
        await env.RSS_DATA.updateMany(['recentReadAt'], ({ recentReadAt = {} }) => {
            const history = recentReadAt || {};
            history[normLink] = Math.max(Number(history[normLink]) || 0, at);
            // Keep extra history beyond the view's seven-day window.
            const bounded = Object.fromEntries(Object.entries(history)
                .filter(([, value]) => Number.isFinite(Number(value)) && Number(value) > 0)
                .sort((a, b) => Number(b[1]) - Number(a[1]))
                .slice(0, 4000));
            storedAt = bounded[normLink] || at;
            return { recentReadAt: JSON.stringify(bounded) };
        });

        publishAppEvent('user-state-changed', {
            kind: 'recent-read',
            link: normLink,
            at: storedAt
        });

        res.json({ success: true, link: normLink, at: storedAt });
    }));

    app.post('/api/toggle', authMiddleware, serializeStateWrite(async (req, res) => {
        const { link, list, forceAdd, forceRemove } = req.body;
        if (!['readStates', 'savedStates', 'boardStates', 'hiddenStates'].includes(list)) return res.status(400).send('Invalid List');

        const normLink = normalizeStateUrl(link);
        const bumpLinks = list === 'readStates' && forceAdd ? new Set([link]) : null;
        const stateArray = await updateArticleStates(env.RSS_DATA, list, [normLink], bumpLinks, false, items => {
            const remaining = items.filter(item => normalizeStateUrl(item) !== normLink);
            if (!forceRemove && (forceAdd || remaining.length === items.length)) remaining.push(normLink);
            return remaining;
        });

        if (list === 'boardStates' || list === 'savedStates') await boardCache?.reconcileMembership();
        publishAppEvent(
            'user-state-changed',
            {
                kind: 'toggle',
                list,
                changes: [
                    {
                        link: normLink,
                        present: stateArray.some(
                            item =>
                                normalizeStateUrl(item) ===
                                normLink
                        )
                    }
                ]
            }
        );

        res.status(200).send('Toggled');
    }));

    app.post('/api/toggle-batch', authMiddleware, serializeStateWrite(async (req, res) => {
        const { links, list, forceAdd, forceRemove } = req.body;
        if (!['readStates', 'savedStates', 'boardStates', 'hiddenStates'].includes(list)) return res.status(400).send('Invalid List');
        if (!Array.isArray(links)) return res.status(400).send('links must be an array');

        const normalizedLinks = links.map(normalizeStateUrl);
        const bumpLinks = list === 'readStates' && forceAdd ? new Set(links) : null;
        const stateArray = await updateArticleStates(env.RSS_DATA, list, normalizedLinks, bumpLinks, true, items => {
            const state = new Set(items.map(normalizeStateUrl));
            if (forceRemove) normalizedLinks.forEach(link => state.delete(link));
            else if (forceAdd) normalizedLinks.forEach(link => state.add(link));
            return [...state];
        });
        const stateSet = new Set(stateArray);

        if (list === 'boardStates' || list === 'savedStates') await boardCache?.reconcileMembership();
        publishAppEvent(
            'user-state-changed',
            {
                kind: 'toggle-batch',
                list,
                changes: links.map(
                    link => {
                        const normalized =
                            normalizeStateUrl(link);

                        return {
                            link: normalized,
                            present:
                                stateSet.has(
                                    normalized
                                )
                        };
                    }
                )
            }
        );

        res.status(200).send('Toggled Batch');
    }));

}
