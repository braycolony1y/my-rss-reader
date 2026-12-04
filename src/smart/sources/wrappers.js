import { normalizeText, cleanTitleForScoring } from '../text/normalize.js';
import { runSynchronously } from '../../utils/yield-budget.js';

function isGoogleNewsWrapperUrl(value) {
  try {
    const url = new URL(
      String(value || '')
    );

    return (
      url.hostname ===
        'news.google.com' &&
      /\/(?:rss\/)?(?:articles|read)\//i.test(
        url.pathname
      )
    );
  } catch {
    return false;
  }
}

function headlineFingerprint(title) {
  return normalizeText(
    cleanTitleForScoring(
      title || ''
    )
  );
}

export function* dedupeGoogleNewsWrapperSteps(articles) {
  const input = Array.isArray(articles) ? articles : [];
  const directHeadlines = new Set();
  for (let index = 0; index < input.length; index++) {
    const article = input[index];
    if (article?.link && !isGoogleNewsWrapperUrl(article.link)) {
      const fingerprint = headlineFingerprint(article.title);
      if (fingerprint) directHeadlines.add(fingerprint);
    }
    yield 'indexDirectHeadlines';
  }

  const kept = [];
  for (let index = 0; index < input.length; index++) {
    if (!(index in input)) continue;
    const article = input[index];
    const fingerprint = isGoogleNewsWrapperUrl(article?.link) && headlineFingerprint(article?.title);
    if (!fingerprint || !directHeadlines.has(fingerprint)) kept.push(article);
    yield 'dedupeGoogleNewsWrappers';
  }
  return kept;
}

function dedupeGoogleNewsWrappers(articles) {
  return runSynchronously(dedupeGoogleNewsWrapperSteps(articles));
}

export { dedupeGoogleNewsWrappers };
