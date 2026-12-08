import { configuredTechFeedRegion } from '../smart/sources/tech-region.js';

const canonicalDestination = value => String(value || '').replace(/_world$/, '_global').replace(/_foreign$/, '_global');
const destinationsForSource = (category, region) => {
    const normalizedCategory =
        canonicalDestination(category);

    const normalizedRegion =
        region === 'vietnam'
            ? 'vietnam'
            : (
                region
                    ? 'global'
                    : ''
            );

    if (normalizedCategory === 'tech') {
        if (
            normalizedRegion ===
            'vietnam'
        ) {
            return [
                'tech_vietnam'
            ];
        }

        if (
            normalizedRegion ===
            'global'
        ) {
            return [
                'tech_global'
            ];
        }

        return [
            'tech_vietnam',
            'tech_global'
        ];
    }

    if (
        [
            'news',
            'finance'
        ].includes(
            normalizedCategory
        )
    ) {
        if (normalizedRegion) {
            return [
                `${normalizedCategory}_${normalizedRegion}`
            ];
        }

        return [
            `${normalizedCategory}_vietnam`,
            `${normalizedCategory}_global`
        ];
    }

    return normalizedCategory
        ? [normalizedCategory]
        : [];
};
export function rawAllowedDestinations(article, sources) {
    // Source/feed configuration is the hard eligibility boundary.
    // Language is metadata, not geography.
    const configured = sources.filter(
        source =>
            source.enabled !== false &&
            (
                source.url === article.feedUrl ||
                source.fallbackUrl === article.feedUrl
            )
    );
    return [
        ...new Set(
            configured.flatMap(source => {
                const category = canonicalDestination(source.category);
                if ((category === 'news_vietnam' || category === 'finance_vietnam') &&
                    article.smartCategory === category.replace('_vietnam', '_global') &&
                    configuredTechFeedRegion(article.feedUrl, source.region) === null) return [article.smartCategory];
                const region = category === 'tech'
                    ? (article.smartCategory === 'tech' && article.region) || configuredTechFeedRegion(article.feedUrl, source.region)
                    : source.region;
                // Delay prefilter eligibility until a mixed Google feed has publisher evidence.
                return region === null ? [] : destinationsForSource(source.category, region);
            })
        )
    ].filter(Boolean);
}
