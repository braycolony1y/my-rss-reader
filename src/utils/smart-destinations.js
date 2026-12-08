// Old bookmarks and persisted records remain readable; new IDs use Global.
export function canonicalSmartCategory(value) {
    return String(value || '').replace(/_(world|foreign)$/, '_global');
}

export function techRegionOf(article) {
    const region = String(article?.region || '').toLowerCase();
    if (region === 'vietnam') return 'vietnam';
    if (region === 'foreign' || region === 'world' || region === 'global') return 'global';
    const language = String(article?.language || '');
    if (/^vi(?:[-_]|$)/i.test(language)) return 'vietnam';
    if (/^en(?:[-_]|$)/i.test(language)) return 'global';
    return '';
}

export function smartDestination(value, region = 'global') {
    const category = canonicalSmartCategory(value);
    if (['news', 'finance', 'tech'].includes(category)) {
        return `${category}_${region === 'vietnam' ? 'vietnam' : 'global'}`;
    }
    return category;
}
