import { normalizeArticleSourceUrl } from '../../article-source-state.js';
import { canonicalSmartCategory } from '../../utils/smart-destinations.js';
import { HOUR_MS, DAY_MS } from '../config.js';
import { parsePublishedTimestamp, toVietnamIso } from '../dates/publication-time.js';
import { hostFromUrl, publisherIcon } from '../sources/identity.js';
import { configuredTechFeedRegion } from '../sources/tech-region.js';
import { stripHtml } from '../text/normalize.js';
import { inferCategory, isVietnamesePublisher, refineArticleCategory } from './categories.js';
import { normalizedArticleLanguage } from './language.js';
import { createHash } from 'node:crypto';

function normalizeArticle(
  item,
  source = {},
  stored = false
) {
  const link = normalizeArticleSourceUrl(
    item.link || ''
  );

  const sourceTitle =
    source.title ||
    item.feedTitle ||
    hostFromUrl(link) ||
    'News source';

  const cleanedTitle = stripHtml(item.title || 'Untitled');
  const cleanedContent = stripHtml(
    item.content || item.summary || item.description || ''
  ).slice(0, 900);
  const { language, languageSource } = normalizedArticleLanguage(item, cleanedTitle, cleanedContent, stored);
  const feedUrl = source.url || item.feedUrl || '';
  const sourceRegion = source.url ? configuredTechFeedRegion(feedUrl, source.region) : source.region;
  const classification = { ...item, link, feedUrl, language, domain: source.domain || item.domain };
  const isVietnamese = language === 'vi' || isVietnamesePublisher(classification) ||
    sourceRegion === 'vietnam';

  const configuredCategory = canonicalSmartCategory(source.category);
  const rawCategory = sourceRegion === null && !isVietnamese &&
    (configuredCategory === 'news_vietnam' || configuredCategory === 'finance_vietnam')
    ? configuredCategory.replace('_vietnam', '_global')
    : configuredCategory || inferCategory(classification, true, isVietnamese);

  const category =
    refineArticleCategory(classification, rawCategory, isVietnamese);

  const parsedPublicationTime =
    parsePublishedTimestamp(item.pubDate);

  const publicationTimeReliable =
    item.publicationTimeReliable !== false &&
    Number.isFinite(
      parsedPublicationTime
    ) &&
    parsedPublicationTime >=
    Date.UTC(2000, 0, 1) &&
    parsedPublicationTime <=
    Date.now() + 2 * HOUR_MS;

  const sortablePublicationTime =
    publicationTimeReliable
      ? parsedPublicationTime
      : Date.now() - 3.5 * DAY_MS;

  const articleKey =
    link ||
    `${sourceTitle}:${item.guid || ''}`;

  const contentHash = createHash('sha256')
    .update([
      cleanedTitle,
      cleanedContent.slice(0, 500),
      toVietnamIso(sortablePublicationTime),
      category
    ].join('\n'))
    .digest('hex');

  return {
    ...(item.feedbackTraits ? { feedbackTraits: item.feedbackTraits } : {}),
    articleKey,
    contentHash,
    title: cleanedTitle,
    link,
    ...(item.originalLink ? { originalLink: normalizeArticleSourceUrl(item.originalLink) } : {}),
    ...(item.googleNewsDecodeSource ? { googleNewsDecodeSource: item.googleNewsDecodeSource } : {}),
    pubDate: toVietnamIso(sortablePublicationTime),
    rawPubDate: publicationTimeReliable ? undefined : String(item.pubDate || ''),
    publicationTimeReliable,
    content: cleanedContent,

    image:
      item.image ||
      item.imageUrl ||
      '',

    feedTitle: sourceTitle,

    feedIcon:
      publisherIcon(
        source.domain ||
        link
      ) ||
      item.feedIcon ||
      (
        'https://icons.duckduckgo.com/ip3/' +
        hostFromUrl(link) +
        '.ico'
      ),

    feedUrl,

    feedCategory:
      item.feedCategory ||
      category,

    smartCategory: category,
    language,
    languageSource,

    region:
      (
        category.endsWith('_vietnam')
          ? 'vietnam'
          : (
            category.endsWith('_global')
              ? 'foreign'
              : sourceRegion || item.region || ''
          )
      ),

    domain:
      source.domain ||
      item.domain ||
      hostFromUrl(link),

    sourceWeight:
      source.weight ||
      item.sourceWeight ||
      1,

    hiddenSmartSource:
      Boolean(
        source.hiddenSmartSource
      )
  };
}

export { normalizeArticle };
