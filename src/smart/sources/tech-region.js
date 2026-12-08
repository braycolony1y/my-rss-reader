import { publisherKey, resolveAggregatorPublisher } from '../../ranking/outlets.js';
import { googleNewsPublisherHostname, isGoogleNewsHost } from './fetch-identity.js';
import { canonicalSourceUrl, hostFromUrl } from './identity.js';

const googleNewsSite = url => googleNewsPublisherHostname(url, true);

export function googleNewsArticlePublisher(article) {
  const source = hostFromUrl(article.source?.url);
  if (source && !isGoogleNewsHost(source)) return source;
  const domain = hostFromUrl(`https://${article.domain || ''}`);
  return resolveAggregatorPublisher(article) || (isGoogleNewsHost(domain) ? '' : domain);
}

export function configuredTechFeedRegion(url, region) {
  return isGoogleNewsHost(hostFromUrl(url)) && !googleNewsSite(url) ? null : region;
}

export function createTechRegionLookup(sources) {
  const byUrl = new Map();
  const byPublisher = new Map();
  const byName = new Map();
  const feeds = new Map();
  function add(map, key, region) {
    if (key) map.set(key, map.has(key) && map.get(key) !== region ? '' : region);
  }
  function publisherRegion(host) {
    if (byPublisher.has(host)) return byPublisher.get(host);
    const dot = host?.indexOf('.') ?? -1;
    return dot < 0 ? '' : publisherRegion(host.slice(dot + 1));
  }
  for (const source of sources) {
    const { region } = source;
    if (region !== 'vietnam' && region !== 'foreign') continue;
    const host = hostFromUrl(source.url);
    const site = isGoogleNewsHost(host) ? googleNewsSite(source.url) : host;
    if (!site) continue;
    const domain = hostFromUrl(`https://${source.domain || site}`);
    add(byPublisher, isGoogleNewsHost(domain) ? site : domain, region);
    add(byName, publisherKey(source.title), region);
    for (const url of [source.url, source.fallbackUrl]) {
      if (configuredTechFeedRegion(url, region)) add(byUrl, canonicalSourceUrl(url), region);
    }
  }

  return (article, useStoredRegion = true) => {
    const url = article.feedUrl || '';
    if (!feeds.has(url)) {
      const host = hostFromUrl(url);
      const google = isGoogleNewsHost(host);
      const site = google ? googleNewsSite(url) : host;
      feeds.set(url, { unscoped: google && !site, google, region: byUrl.get(canonicalSourceUrl(url)) || publisherRegion(site) });
    }
    const { google, unscoped, region } = feeds.get(url);
    if (!google && region) return region;
    const host = hostFromUrl(article.link);
    // An unscoped Google feed's locale describes the feed, not its publishers.
    const wrapped = isGoogleNewsHost(host);
    const publisher = wrapped ? googleNewsArticlePublisher(article) : host;
    const resolvedRegion = wrapped && byName.has(publisher) ? byName.get(publisher) : publisherRegion(publisher);
    return resolvedRegion || region || (useStoredRegion && !unscoped ? article.region : '') || '';
  };
}
