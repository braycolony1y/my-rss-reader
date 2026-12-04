import { rawAllowedDestinations } from '../../ranking/destinations.js';
import { getPrefilterStore, evaluateCandidate, fullyExcluded } from './state.js';
import { prefilterEnabled } from './policy.js';
import { createYielder } from '../../utils/yield-budget.js';

// The source arrays retain every RSS item. Only Smart-specific resolution and
// speculative body warming receive this filtered view; ordinary reads still work.
export async function sourceWorkView(db, results, sources, metrics = {}, yielder = createYielder()) {
  if (!prefilterEnabled()) return results;
  yielder.observe('loadSourcePrefilterStore');
  const store = await getPrefilterStore(db, metrics, yielder);
  yielder.reset();
  const view = [];
  for (const result of results) {
    const articles = [];
    for (const article of result.articles || []) {
      evaluateCandidate(store, article, rawAllowedDestinations(article, sources), undefined, 'pre_source_resolution');
      if (!fullyExcluded(article)) articles.push(article);
      const pause = yielder.maybeYield('prefilterSourceArticles');
      if (pause) await pause;
    }
    view.push({ ...result, articles });
  }
  yielder.observe('prefilterSourceArticles');
  await store.persist(yielder);
  yielder.reset();
  return view;
}
