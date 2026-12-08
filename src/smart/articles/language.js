import { stripHtml } from '../text/normalize.js';

const vietnameseLetters = /[đăơư\u1ea0-\u1ef9]/i;
const sharedAccentedLetters = /[àáâãèéêìíòóôõùúý]/i;
const vietnameseWords = /^(?:của|và|với|tại|người|công|những|được|trên|này|là|đã|có|mới|giá|vàng|chào|sáng|báo|mùa|hè)$/i;
const englishWords = 'the|and|of|for|in|with|from|by|is|are|this|that|after|said|has|have|will|according';
const englishWord = new RegExp(`^(?:${englishWords})$`, 'i');
const possibleEnglishWord = new RegExp(`(?<![a-z])(?:${englishWords})(?![a-z])`, 'i');

function guessLanguage(title, content) {
  const text = `${title} ${content}`.normalize('NFC');
  const hasVietnameseLetter = vietnameseLetters.test(text);
  // ASCII boundaries overcount possible English words in a Unicode token.
  // With none, a distinct Vietnamese letter alone decides the result.
  if (hasVietnameseLetter && !possibleEnglishWord.test(text)) return 'vi';
  if (hasVietnameseLetter || sharedAccentedLetters.test(text)) {
    let vietnamese = 0;
    let english = 0;
    let words = 0;
    let accented = 0;
    for (const [word] of text.matchAll(/\p{L}[\p{L}\p{M}]*/gu)) {
      words++;
      if (vietnameseLetters.test(word) || vietnameseWords.test(word)) vietnamese++;
      else if (englishWord.test(word)) english++;
      else if (!hasVietnameseLetter && sharedAccentedLetters.test(word)) accented++;
    }
    // A few distinctly Vietnamese words can be a single name in English coverage.
    if (vietnamese && (english < 2 || english * 2 < vietnamese)) return 'vi';
    // Short Vietnamese phrases can consist entirely of letters shared with other languages.
    if (!english && accented >= 2 && accented * 4 >= words * 3) return 'vi';
  }
  return /[a-z]{3,}/i.test(text) ? 'en' : 'unknown';
}

function detectArticleLanguage(article) {
  return languageCode(article?.language || article?.lang) || guessLanguage(
    stripHtml(article?.title || ''),
    stripHtml(article?.content || article?.summary || article?.description || '').slice(0, 900)
  );
}

function languageCode(value) {
  const code = String(value || '').trim().toLowerCase();
  return /^(?:vi|en)(?:[-_]|$)/.test(code) ? code.slice(0, 2) : code;
}

function normalizedArticleLanguage(article, title, content, stored = false) {
  const explicit = languageCode(article.lang || (article.languageSource === 'feed' || (!stored && !article.articleKey) ? article.language : ''));
  if (explicit && explicit !== 'unknown') {
    return { language: explicit, languageSource: 'feed' };
  }
  // Legacy Smart rows persisted a guess in `language`. Only the separate
  // `lang` field or a tagged feed value can identify explicit stored metadata.
  const language = article.languageSource === 'detected' && article.language
    ? article.language : guessLanguage(title, content);
  return { language, languageSource: 'detected' };
}

function refreshStoredArticleLanguage(article) {
  if (article.languageSource) return article;
  const result = normalizedArticleLanguage(article, article.title || '', article.content || '', true);
  return result.language === article.language && result.languageSource !== 'feed' ? article : { ...article, ...result };
}

const isVietnameseArticle = article => detectArticleLanguage(article) === 'vi';
const isEnglishArticle = article => detectArticleLanguage(article) === 'en';

export { detectArticleLanguage, normalizedArticleLanguage, refreshStoredArticleLanguage, isVietnameseArticle, isEnglishArticle };
