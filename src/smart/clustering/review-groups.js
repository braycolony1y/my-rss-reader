import { getArticleId, createGroupId } from '../articles/identity.js';
import { validatePartitionSteps } from './partition-validation.js';
import { detectEventConflicts } from './event-evidence.js';
import { runSynchronously, runYielding } from '../../utils/yield-budget.js';

function* prepareReviewGroups(groups, automatic) {
  const owner = new Map();
  const articleById = new Map();

  for (let index = 0; index < automatic.length; index++) {
    for (const article of automatic[index].articles) {
      const articleId = getArticleId(article);
      owner.set(articleId, index);
      articleById.set(articleId, article);
      yield 'indexReviewOwners';
    }
  }

  for (const group of groups) {
    for (const article of group.articles || []) {
      articleById.set(getArticleId(article), article);
      yield 'indexReviewArticles';
    }
  }

  function* indexArticles(articles) {
    const unique = new Map();
    for (const article of articles || []) {
      unique.set(getArticleId(article), article);
      yield 'indexReviewComponent';
    }
    return unique;
  }

  function* dedupeComponents(components) {
    const result = [];
    const seen = new Set();
    for (const component of components || []) {
      const indexed = yield* indexArticles(component);
      if (!indexed.size) continue;
      const ids = [...indexed.keys()].sort((left, right) => left.localeCompare(right));
      const key = ids.join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      const articles = [];
      for (const id of ids) {
        articles.push(indexed.get(id));
        yield 'orderReviewComponent';
      }
      result.push(articles);
    }
    return result;
  };

  const result = [];
  for (const group of groups) {
    const originalArticles = [...(yield* indexArticles(group.articles)).values()];
    const storedComponents = [];
    if (Array.isArray(group.deterministicComponents)) {
      for (const componentIds of group.deterministicComponents) {
        const component = [];
        for (const id of componentIds || []) {
          const article = articleById.get(id);
          if (article) component.push(article);
          yield 'restoreReviewComponents';
        }
        storedComponents.push(component);
      }
    }
    const affected = [...new Set(originalArticles.map(article => owner.get(getArticleId(article))))]
      .filter(index => index !== undefined);
    const affectedComponents = affected.map(index => automatic[index].articles);
    const established = affected.filter(index => automatic[index].established || automatic[index].articles.length > 1);
    let conflict = false;
    conflicts:
    for (const index of established) {
      for (const member of automatic[index].articles) {
        for (const article of originalArticles) {
          yield 'checkReviewConflicts';
          if (owner.get(getArticleId(article)) !== index && detectEventConflicts(member, article).hasHardConflict) {
            conflict = true;
            break conflicts;
          }
        }
      }
    }
    const fullRepartition = established.length > 1 || conflict;
    const articles = fullRepartition ? affected.flatMap(index => automatic[index].articles) : affected.flatMap(index => {
      const component = automatic[index];
      if (!established.includes(index)) return component.articles;
      return [component.articles.slice().sort((a, b) => getArticleId(a).localeCompare(getArticleId(b)))[0]];
    });
    const deferredComponents = yield* dedupeComponents([
      ...storedComponents,
      ...affectedComponents
    ]);
    const reviewUniverse = [...(yield* indexArticles([
      ...originalArticles,
      ...deferredComponents.flat()
    ])).values()];

    result.push({
      ...group,
      articles: articles.length ? [...(yield* indexArticles(articles)).values()] : originalArticles,
      fullRepartition,
      deferredComponents:
        deferredComponents.length
          ? deferredComponents
          : originalArticles.map(article => [article]),
      reviewUniverse
    });
    yield 'prepareReviewGroups';
  }

  // Review requests sharing a component must be decided together. Applying
  // two separate pair decisions would let their shared article bridge them.
  for (let i = 0; i < result.length; i++) {
    for (let j = i + 1; j < result.length;) {
      yield 'combineReviewGroups';
      const ids = new Set(result[i].articles.map(getArticleId));
      if (result[j].articles.some(a => ids.has(getArticleId(a)))) {
        const merged = yield* indexArticles([...result[i].articles, ...result[j].articles]);
        const touched = new Set(
          [...merged.keys()]
            .map(id => owner.get(id))
            .filter(index => index !== undefined)
        );
        const touchedArticles = [...touched].flatMap(index => automatic[index].articles);
        const deferredComponents = yield* dedupeComponents([
          ...(result[i].deferredComponents || []),
          ...(result[j].deferredComponents || []),
          ...[...touched].map(index => automatic[index].articles)
        ]);
        const reviewUniverse = [...(yield* indexArticles([
          ...(result[i].reviewUniverse || []),
          ...(result[j].reviewUniverse || []),
          ...touchedArticles,
          ...deferredComponents.flat()
        ])).values()];
        result[i] = {
          ...result[i],
          fullRepartition: true,
          articles: touchedArticles.length ? [...(yield* indexArticles(touchedArticles)).values()] : [...merged.values()],
          deferredComponents,
          reviewUniverse
        };
        result.splice(j, 1);
        i = -1;
        break;
      } else {
        j++;
      }
    }
  }

  for (let index = 0; index < result.length; index++) {
    const group = result[index];
    result[index] = { ...group, id: createGroupId(group.articles) };
    yield 'identifyReviewGroups';
  }
  return result;
}

const prepareIncrementalReviewGroups = (groups, automatic) =>
  runSynchronously(prepareReviewGroups(groups, automatic));
const prepareIncrementalReviewGroupsAsync = (groups, automatic, yielder) =>
  runYielding(prepareReviewGroups(groups, automatic), yielder);

function* integrateReviewSteps(automatic, reviewed, requests) {
  const broadIds = new Set();
  for (const group of requests) {
    if (!group.fullRepartition) continue;
    for (const article of group.reviewUniverse || group.articles) {
      broadIds.add(getArticleId(article));
      yield 'indexRepartitionArticles';
    }
  }
  let groups = [];
  for (const group of automatic) {
    const articles = group.articles.filter(article => !broadIds.has(getArticleId(article)));
    if (articles.length) groups.push({ ...group, articles });
    yield 'keepAutomaticGroups';
  }
  for (const partition of reviewed) {
    yield 'applyReviewPartitions';
    if (partition.verification?.method === 'deferred') {
      const deferredIds = new Set(partition.articles.map(getArticleId));
      const kept = [];
      for (const group of groups) {
        if (!group.articles.some(article => deferredIds.has(getArticleId(article)))) kept.push(group);
        yield 'replaceDeferredGroups';
      }
      groups = kept;
      groups.push(partition);
      continue;
    }
    if (partition.articles.some(a => broadIds.has(getArticleId(a)))) { groups.push(partition); continue; }
    // A negative pair decision leaves both automatic components intact.
    if (partition.articles.length < 2) continue;
    const ids = new Set(partition.articles.map(getArticleId));
    const touched = [];
    for (const group of groups) {
      if (group.articles.some(article => ids.has(getArticleId(article)))) touched.push(group);
      yield 'findMergedGroups';
    }
    const members = [...new Map(touched.flatMap(g => g.articles).map(a => [getArticleId(a), a])).values()];
    const proposed = { clusters: [{ articleIds: members.map(getArticleId) }], uncertain: false };
    if (!(yield* validatePartitionSteps(proposed, members))) {
      // A resolver merge is optional: when it does not validate against the established events it is simply not applied.
      if (partition.verification?.method === 'deterministic_resolver') continue;
      const error = new Error('Incremental match conflicts with established event; retaining previous clusters.');
      error.code = 'CLUSTER_VERIFICATION_UNRESOLVED'; throw error;
    }
    const touchedSet = new Set(touched);
    const kept = [];
    for (const group of groups) {
      if (!touchedSet.has(group)) kept.push(group);
      yield 'replaceMergedGroups';
    }
    groups = kept;
    groups.push({ ...partition, articles: members });
  }
  // Do not turn an explicit separation into a merge through a different pair.
  const partitionsByRequest = new Map();
  for (const partition of reviewed) {
    const id = partition.reviewRequestId;
    if (!partitionsByRequest.has(id)) partitionsByRequest.set(id, []);
    partitionsByRequest.get(id).push(partition);
    yield 'indexReviewPartitions';
  }
  // Each article can participate in multiple requests. Index those assignments
  // once, then check each final group only against the requests it touches.
  const assignments = new Map();
  for (const { id } of requests) {
    const partitions = partitionsByRequest.get(id);
    if (!partitions?.length || partitions.every(partition => partition.verification?.method === 'deferred')) continue;
    partitionsByRequest.delete(id);
    const partitionById = new Map();
    for (let index = 0; index < partitions.length; index++) {
      for (const article of partitions[index].articles) {
        partitionById.set(getArticleId(article), index);
        yield 'indexReviewAssignments';
      }
    }
    for (const [articleId, index] of partitionById) {
      if (!assignments.has(articleId)) assignments.set(articleId, []);
      assignments.get(articleId).push([id, index]);
      yield 'indexReviewAssignments';
    }
  }
  if (assignments.size) {
    for (const group of groups) {
      if (group.articles.length > 1) {
        const seen = new Map();
        for (const article of group.articles) {
          for (const [id, index] of assignments.get(getArticleId(article)) || []) {
            if (seen.has(id) && seen.get(id) !== index) {
              const error = new Error('Affected comparisons disagree; retaining the last valid event state.');
              error.code = 'CLUSTER_VERIFICATION_UNRESOLVED'; throw error;
            }
            seen.set(id, index);
          }
          yield 'validateReviewAssignments';
        }
      }
      yield 'validateReviewAssignments';
    }
  }
  return groups;
}

const integrateIncrementalReviews = (automatic, reviewed, requests) =>
  runSynchronously(integrateReviewSteps(automatic, reviewed, requests));

function deferredReviewPartitions(
  group,
  reason = 'verification_pending'
) {
  const deferredComponents =
    Array.isArray(group?.deferredComponents) &&
    group.deferredComponents.length
      ? group.deferredComponents
      : (group?.reviewUniverse || group?.articles || [])
        .map(article => [article]);

  // Stored and freshly computed deterministic components can overlap. Every
  // article must be published exactly once, so assign each article to the
  // largest component that claims it (stable for equal sizes).
  const claimed = new Set();
  const disjointComponents = deferredComponents
    .filter(component => component?.length)
    .map((component, order) => ({ component, order }))
    .sort((left, right) => right.component.length - left.component.length || left.order - right.order)
    .map(({ component, order }) => ({
      order,
      component: component.filter(article => {
        const id = getArticleId(article);
        if (claimed.has(id)) return false;
        claimed.add(id);
        return true;
      })
    }))
    .filter(entry => entry.component.length)
    .sort((left, right) => left.order - right.order)
    .map(entry => entry.component);

  return disjointComponents
    .map(component => ({
      reviewRequestId: group.id,
      id: createGroupId(component),
      articles: component,
      verified: false,
      providerId: null,
      model: null,
      verifiedAt: null,
      verification: {
        method: 'deferred',
        reason
      }
    }));
}

export { prepareIncrementalReviewGroups, prepareIncrementalReviewGroupsAsync, integrateIncrementalReviews, integrateReviewSteps, deferredReviewPartitions };
