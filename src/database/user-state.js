import { normalizeStateUrl } from '../utils/state-url.js';
import { cleanGoogleNewsDestination, googleNewsArticleId } from '../articles/google-news-decode.js';
import { normalizeBlockedKeywordEntries, normalizeBlockedText } from '../filters/content-filter.js';

export const ARTICLE_STATE_LIMIT = 2000;
export const RECENT_READ_LIMIT = 4000;
export const ARTICLE_STATE_LISTS = ['readStates', 'savedStates', 'boardStates', 'hiddenStates'];

export const BLOCKED_KEYWORD_TONE_ALIASES = 'blockedKeywordToneAliases';
const legacyEntries = values => normalizeBlockedKeywordEntries(values, { tonePlacement: false });

export function blockedKeywordChanges(current, { keywords: replacement, add, remove, tonePlacement }, previousAliases = []) {
    const entries = normalizeBlockedKeywordEntries(current);
    const previous = new Set(entries.map(entry => entry.normalized));
    const aliases = new Set(previousAliases);
    const stored = legacyEntries(current);
    const legacy = Array.isArray(replacement);
    const input = tonePlacement ? normalizeBlockedKeywordEntries : legacyEntries;
    const removed = new Set(input(remove).map(entry => entry.normalized));
    const additions = legacy ? replacement : add;
    for (const entry of [...stored, ...legacyEntries(additions)]) {
        const key = normalizeBlockedText(entry.keyword);
        if (entry.normalized !== key) aliases.add(key);
    }
    const next = normalizeBlockedKeywordEntries(legacy ? replacement : [
        ...(tonePlacement ? entries : stored).filter(entry => !removed.has(entry.normalized)).map(entry => entry.keyword),
        ...(additions || [])
    ]);
    const retained = new Set(next.map(entry => entry.normalized));
    const lost = entries.filter(entry => !retained.has(entry.normalized));
    const losses = lost.length;
    const clearing = entries.length > 0 && next.length === 0;
    // A tab from before the collapse may be trying to delete just one spelling.
    // Require the tone-aware client for a removal that would now delete the entire group.
    if (!tonePlacement && lost.some(entry => aliases.has(entry.normalized))) {
        throw Object.assign(Error('This filter changed spelling. Reload the reader before removing it.'),
            { code: 'BLOCKED_KEYWORDS_REDUCTION' });
    }
    // A named, single removal can clear the last entry. A replacement or a
    // batch cannot wipe existing settings, including from a stale reader tab.
    if ((clearing && (legacy || removed.size !== 1)) || losses > 10 ||
        (losses >= 5 && losses >= entries.length / 4)) {
        throw Object.assign(Error('Too many content filters would be removed. Load the saved filters and remove a few at a time.'),
            { code: 'BLOCKED_KEYWORDS_REDUCTION' });
    }
    return {
        keywords: next.map(entry => entry.keyword),
        aliases: [...aliases],
        added: legacy ? [] : next.filter(entry => !previous.has(entry.normalized)).map(entry => entry.keyword)
    };
}

export function aliasesFromMappings(links, mappings) {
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

export function articleStateChanges(current, { list, links, batch, forceAdd, forceRemove }) {
    const normalized = links.map(normalizeStateUrl);
    const items = current[list] || [];
    let next;
    if (batch) {
        const state = new Set(items.map(normalizeStateUrl));
        if (forceRemove) normalized.forEach(link => state.delete(link));
        else if (forceAdd) normalized.forEach(link => state.add(link));
        next = [...state];
    } else {
        next = items.filter(link => normalizeStateUrl(link) !== normalized[0]);
        if (!forceRemove && (forceAdd || next.length === items.length)) next.push(normalized[0]);
    }
    next = capArticleStates(next, current.googleNewsUrlCache);
    const writes = { [list]: next };
    const requestedLinks = new Set(links);
    if (list === 'readStates' && forceAdd) {
        for (const key of ['savedStates', 'boardStates']) {
            const entries = current[key] || [];
            const matches = entries.filter(link => requestedLinks.has(link));
            if (matches.length) writes[key] = [
                ...entries.filter(link => !requestedLinks.has(link)), ...(batch ? matches : matches.slice(0, 1))
            ];
        }
    }
    const present = new Set(next.map(normalizeStateUrl));
    const changes = normalized.map(link => ({ link, present: present.has(link) }));
    const requested = new Set(normalized);
    for (const link of new Set(items.map(normalizeStateUrl))) {
        if (!requested.has(link) && !present.has(link)) changes.push({ link, present: false });
    }
    const reordered = Object.fromEntries(['savedStates', 'boardStates'].filter(key => key !== list && writes[key])
        .map(key => [key, [...new Set(writes[key].filter(link => requestedLinks.has(link)))]]));
    return { writes, changes, reordered };
}
