function hashText(hash, text) {
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash;
}

function stableId(value) {
  const hash = hashText(2166136261, String(value || ''));
  return (hash >>> 0).toString(36);
}

export function* stableIdPartSteps(parts, separator) {
  let hash = 2166136261;
  for (let index = 0; index < parts.length; index++) {
    if (index) hash = hashText(hash, separator);
    hash = hashText(hash, parts[index]);
    yield 'hashSignature';
  }
  return (hash >>> 0).toString(36);
}

function getArticleId(article) {
  if (article?.link) {
    return `a_${stableId(article.link)}`;
  }

  if (article?.id) {
    return `a_${stableId(article.id)}`;
  }

  return `a_${stableId([
    article?.title,
    article?.pubDate,
    article?.feedTitle
  ].filter(Boolean).join('|'))}`;
}

function createGroupId(articles) {
  const ids = articles
    .map(getArticleId)
    .sort();

  return `g_${stableId(ids.join('|'))}`;
}

export { stableId, getArticleId, createGroupId };
