import { readMany } from '../database/read-many.js';
import { authMiddleware } from '../middleware/auth.js';
import { normalizeStateUrl } from '../utils/article-utils.js';
import { publishAppEvent } from '../events.js';
import { aliasesFromMappings, ARTICLE_STATE_LISTS, ARTICLE_STATE_LIMIT, RECENT_READ_LIMIT, articleStateChanges } from '../database/user-state.js';
import { googleNewsArticleId } from '../articles/google-news-decode.js';

async function articleStateAliases(db, links) {
    const wrappers = links.map(normalizeStateUrl).filter(link => googleNewsArticleId(link));
    if (!wrappers.length) return new Map();
    const mappings = db.getEntries
        ? await db.getEntries('googleNewsUrlCache', [...new Set(wrappers)])
        : await db.get('googleNewsUrlCache', { type: 'json' });
    return aliasesFromMappings(links, mappings);
}

async function updateArticleStates(db, command) {
    if (db.applyArticleState) return db.applyArticleState(command);
    const { list, links, forceAdd } = command;
    const bumps = list === 'readStates' && forceAdd ? ['savedStates', 'boardStates'] : [];
    let result;
    await db.updateMany([list, ...bumps, 'googleNewsUrlCache'], current => {
        result = articleStateChanges(current, command);
        return Object.fromEntries(Object.entries(result.writes).map(([key, values]) => [key, JSON.stringify(values)]));
    }, {
        readProjections: { googleNewsUrlCache: { stateList: list, links, limit: ARTICLE_STATE_LIMIT } }
    });
    return result;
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
    const serializeStateWrite = handler => {
        if (env.RSS_DATA.applyArticleState) return handler;
        return (req, res) => {
            const operation = stateWrites.then(() => handler(req, res));
            stateWrites = operation.catch(() => {});
            return operation;
        };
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
        if (env.RSS_DATA.bumpRecentRead) storedAt = await env.RSS_DATA.bumpRecentRead(normLink, at);
        else await env.RSS_DATA.updateMany(['recentReadAt'], ({ recentReadAt = {} }) => {
            const history = recentReadAt || {};
            history[normLink] = Math.max(Number(history[normLink]) || 0, at);
            // Keep extra history beyond the view's seven-day window.
            const bounded = Object.fromEntries(Object.entries(history)
                .filter(([, value]) => Number.isFinite(Number(value)) && Number(value) > 0)
                .sort((a, b) => Number(b[1]) - Number(a[1]))
                .slice(0, RECENT_READ_LIMIT));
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

    for (const [path, batch] of [['/api/toggle', false], ['/api/toggle-batch', true]]) {
        app.post(path, authMiddleware, serializeStateWrite(async (req, res) => {
            const { link, links: batchLinks, list, forceAdd, forceRemove } = req.body || {};
            if (!ARTICLE_STATE_LISTS.includes(list)) return res.status(400).send('Invalid List');
            if (batch && !Array.isArray(batchLinks)) return res.status(400).send('links must be an array');
            const links = batch ? batchLinks : [link];
            if (links.some(value => typeof value !== 'string' || !normalizeStateUrl(value))) {
                return res.status(400).send('Invalid article link');
            }
            const { changes, reordered } = await updateArticleStates(env.RSS_DATA, { list, links, batch, forceAdd, forceRemove });
            if (list === 'boardStates' || list === 'savedStates') {
                boardCache?.scheduleMembershipReconciliation?.();
            }
            publishAppEvent('user-state-changed', {
                kind: batch ? 'toggle-batch' : 'toggle', list, changes, reordered
            });
            res.status(200).send(batch ? 'Toggled Batch' : 'Toggled');
        }));
    }
}
