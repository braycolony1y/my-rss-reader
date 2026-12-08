import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { Worker } from 'node:worker_threads';
import { createSmartNewsEngine } from '../smart-news.js';
import { NormalizedSet, hasArticleState } from '../src/utils/article-utils.js';
import { getArticleId } from '../src/smart/articles/identity.js';
import { embeddingCacheKey } from '../src/smart/embeddings/index.js';
import { normalizeArticle } from '../src/smart/articles/normalize.js';
import { requestClusterWorker } from '../src/smart/clustering/worker-request.js';
import { createSqliteDatabaseStore } from '../src/database/sqlite/store.js';
import { createSmartRefresh } from '../src/smart/refresh/run.js';
import { SMART_CLUSTER_VERSION } from '../src/smart/config.js';
import { toVietnamIso } from '../src/smart/dates/publication-time.js';
import { EMBEDDING_MODEL, EMBEDDING_CACHE_VERSION } from '../src/smart/embeddings/config.js';
import { getSmartDestinationPartition } from '../src/smart/clustering/similarity.js';
import { buildSmartApiView } from '../src/ranking/story-candidates.js';
import { buildStorySection, filterStorySection } from '../src/ranking/story-section.js';
import { rawAllowedDestinations } from '../src/ranking/destinations.js';
import { articleIdentity } from '../src/smart/prefilter/identity.js';
import { FILTER_VERSION } from '../src/smart/prefilter/policy.js';
import { runSynchronously } from '../src/utils/yield-budget.js';
import { fastParseRSS } from '../feed-parsers.js';

test('missing article links never match URL state', () => {
  const state = new NormalizedSet(['https://a/x', undefined]);
  assert.equal(state.has(undefined), false);
  assert.equal(state.has(''), false);
  assert.equal(hasArticleState(state, { articleKey: 'k' }), false);
  assert.equal(hasArticleState(new Set([undefined, '']), { articleKey: 'k' }), false);
  assert.equal(hasArticleState(state, { originalLink: 'https://a/x/' }), true);
});

test('targeted Smart refresh durably corrects legacy destinations and reuses the next snapshot', async t => {
  const root = await mkdtemp('/tmp/rss-smart-metadata-');
  const owner = createSqliteDatabaseStore({ root });
  t.after(async () => { await owner.close(); await rm(root, { recursive: true, force: true }); });
  const db = owner.env.RSS_DATA;
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const date = (days = 0) => toVietnamIso(now - days * 86400000);
  const legacy = (link, title, smartCategory = 'news_vietnam', extra = {}) => ({
    articleKey: link, link, title, pubDate: date(), content: '', feedTitle: new URL(link).hostname,
    domain: new URL(link).hostname, feedCategory: smartCategory, smartCategory, language: 'vi', region: 'vietnam', ...extra
  });
  const cluster = (article, relatedArticles = []) => ({ ...article, clusterId: article.link,
    relatedArticles, verification: { method: 'fixture' } });
  const mixedGoogleFeed = 'https://news.google.com/rss/search?q=election&gl=VN';
  const wrapper = id => `https://news.google.com/rss/articles/${id}`;
  const fortune = legacy('https://fortune.com/markets', "L’Oréal shares rise as the market opens", 'finance_vietnam');
  const bbc = legacy('https://bbc.com/report', 'Sánchez announces the result of the vote');
  const wrappedBbc = legacy(wrapper('bbc'), 'Sánchez addresses voters after the election result - BBC', 'news_vietnam', { feedUrl: mixedGoogleFeed });
  const wrappedZnews = legacy(wrapper('znews'), 'Sánchez speaks to reporters about the election - Znews', 'news_vietnam', { feedUrl: mixedGoogleFeed });
  const znews = legacy('https://znews.vn/report', 'Untitled');
  const baomoi = legacy('https://baomoi.com/report', 'Untitled', 'news_vietnam', { language: 'en' });
  const localSource = { title: 'Local outlet', url: 'https://local.test/feed', region: 'vietnam', category: 'news_vietnam' };
  const configuredVietnam = legacy('https://local.test/report', 'The election result is in', 'news_vietnam', { feedUrl: localSource.url });
  const archivedLead = legacy('https://znews.vn/archive', 'Untitled', 'news_vietnam', { pubDate: date(4) });
  const archivedMember = legacy('https://time.com/archive', 'González addresses the council', 'news_vietnam', { pubDate: date(4) });
  const filtered = legacy('https://foxnews.com/blocked', 'Blocked topic on the González visit');
  const identity = articleIdentity(filtered);
  const decisions = { news_vietnam: { section: 'news_vietnam', filterVersion: FILTER_VERSION, status: 'exclude', final: true } };
  Object.assign(filtered, { smartTopPrefilterKey: identity.key, smartTopPrefilterSections: ['news_vietnam'], smartTopPrefilter: decisions });
  const filteredMember = legacy('https://time.com/blocked', 'The González visit was postponed');
  const techSource = { title: 'Techmeme', url: 'https://techmeme.com/feed.xml', region: 'foreign', category: 'tech' };
  const tech = legacy('https://techmeme.com/old', 'Méndez writes about a new AI chip', 'tech', { feedUrl: techSource.url, pubDate: date(8) });
  const techMember = legacy('https://reuters.com/old', 'Méndez writes about a new AI chip', 'tech', { feedUrl: techSource.url, pubDate: date(8) });
  const activeTech = legacy('https://techmeme.com/recent', 'Méndez writes about a new AI chip', 'tech', { feedUrl: techSource.url, sourceWeight: 2 });
  const activeTechMember = legacy('https://reuters.com/recent', 'Méndez writes about a new AI chip', 'tech',
    { feedUrl: techSource.url, originalLink: wrapper('reuters') });
  const rawOnly = legacy(wrapper('unknown'), 'Mélenchon addresses the council', 'news_vietnam', { feedUrl: mixedGoogleFeed });
  const rss = fastParseRSS(`<rss><item><title>L’Oréal shares rise after the announcement</title>` +
    `<link>https://fortune.com/new</link><pubDate>${date()}</pubDate></item>` +
    `<item><title>Sánchez speaks after the vote</title><link>https://bbc.com/new</link><pubDate>${date()}</pubDate></item>` +
    `<item><title>Untitled</title><link>https://znews.vn/new</link><pubDate>${date()}</pubDate></item></rss>`);
  const subscribed = rss.items.map((item, index) => ({ ...item, feedUrl: `https://${new URL(item.link).hostname}/rss`,
    feedTitle: new URL(item.link).hostname, feedCategory: index === 0 ? 'Business' : 'News' }));

  await db.putMany({ articles: JSON.stringify(subscribed),
    smartClusters: JSON.stringify([cluster(fortune), cluster(bbc, [wrappedBbc, wrappedZnews]), cluster(znews),
      cluster(baomoi), cluster(configuredVietnam), cluster(archivedLead, [archivedMember]),
      cluster(filtered, [filteredMember]), cluster(tech, [techMember]), cluster(activeTech, [activeTechMember])]),
    smartRawArticles: JSON.stringify([fortune, rawOnly]),
    blockedArticleKeywords: JSON.stringify(['Blocked topic']),
    hiddenStates: JSON.stringify([archivedMember.link, activeTechMember.originalLink]),
    smartTopPrefilterState: JSON.stringify({ filterVersion: FILTER_VERSION, records: [{ identity, decisions, updatedAt: now }] }),
    smartClusteringAlgorithmVersion: SMART_CLUSTER_VERSION,
    smartEmbeddingIdentity: `${EMBEDDING_MODEL}:${EMBEDDING_CACHE_VERSION}` });
  const worker = new EventEmitter();
  let workerCalls = 0;
  const groupedLinks = new Set([bbc.link, wrappedBbc.link, activeTech.link, activeTechMember.link]);
  worker.postMessage = message => {
    workerCalls++;
    assert.ok(!message.existingClusters.some(row => row.link === bbc.link), 'mixed routing cannot import old membership');
    assert.ok(!message.articles.some(row => [filtered.link, filteredMember.link, tech.link].includes(row.link)));
    const grouped = new Map();
    for (const article of message.articles) {
      const key = groupedLinks.has(article.link) ? getSmartDestinationPartition(article) : article.link;
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(getArticleId(article));
    }
    queueMicrotask(() => worker.emit('message', { type: 'result', result: {
      autoMergedClusters: [...grouped].map(([id, articles]) => ({ id, articles })), ambiguousGroups: []
    } }));
  };
  const refresh = createSmartRefresh({ db, helpers: {}, getSources: async () => [],
    getSourceSettings: async () => [localSource, techSource], getSettings: async () => ({}),
    setStatus: async () => {}, clusterWorkerFactory: () => worker });

  const first = await refresh.sync(null, 'news_vietnam');
  assert.equal(first.ok, true, first.error);
  const snapshot = await db.get('smartClusters', { type: 'json' });
  const rows = new Map(snapshot.flatMap(row => [row, ...row.relatedArticles]).map(row => [row.link, row]));
  const check = (link, smartCategory, region) => {
    const row = rows.get(link);
    assert.equal(row?.smartCategory, smartCategory, link);
    assert.equal(row.region, region, link);
    assert.equal(row.language, 'en', link);
  };
  for (const row of [bbc, wrappedBbc, archivedMember, filtered, filteredMember, rawOnly, subscribed[1]]) check(row.link, 'news_global', 'foreign');
  for (const row of [fortune, subscribed[0]]) check(row.link, 'finance_global', 'foreign');
  for (const row of [wrappedZnews, znews, baomoi, configuredVietnam, archivedLead, subscribed[2]]) check(row.link, 'news_vietnam', 'vietnam');
  for (const row of [tech, techMember, activeTech, activeTechMember]) check(row.link, 'tech', 'foreign');
  assert.equal(rows.get(archivedLead.link).clusterId, archivedLead.link);
  assert.equal(rows.get(filtered.link).relatedArticles[0].link, filteredMember.link);
  assert.deepEqual(rows.get(filtered.link).smartTopPrefilterSections, []);
  assert.deepEqual((await db.get('smartTopPrefilterState', { type: 'json' })).records[0].decisions, decisions);
  assert.deepEqual(rawAllowedDestinations(rows.get(wrappedBbc.link),
    [{ url: mixedGoogleFeed, category: 'news_vietnam', region: 'vietnam' }]), ['news_global']);
  const globalNews = runSynchronously(buildSmartApiView(snapshot, 'news', 'global'));
  const vietnamNews = runSynchronously(buildSmartApiView(snapshot, 'news', 'vietnam'));
  assert.ok(globalNews.some(row => row.link === archivedMember.link));
  assert.ok(vietnamNews.some(row => row.link === wrappedZnews.link));
  assert.ok(vietnamNews.every(row => row.link !== archivedMember.link));
  assert.equal(rows.get(activeTechMember.link).originalLink, activeTechMember.originalLink);
  const hidden = await db.get('hiddenStates', { type: 'json' });
  assert.deepEqual(hidden, [archivedMember.link, activeTechMember.originalLink]);
  const viewOptions = { hiddenSet: new NormalizedSet(hidden), readSet: new Set(), keywords: ['blocked topic'] };
  const filteredLinks = (articles, destination) => {
    const section = runSynchronously(buildStorySection(articles, destination, now, () => null, 'legacy'));
    return runSynchronously(filterStorySection(section, viewOptions)).selected.filter(Boolean);
  };
  assert.ok(filteredLinks(globalNews, 'news_global').every(row => ![archivedMember.link, filtered.link].includes(row.link)));
  const techView = filteredLinks([rows.get(activeTech.link)], 'tech_global');
  assert.equal(techView[0].article.relatedArticles.length, 0, 'the hidden alias still applies after publication');
  const raw = await db.get('smartRawArticles', { type: 'json' });
  assert.deepEqual(raw.map(row => [row.smartCategory, row.language, row.region]),
    [['finance_global', 'en', 'foreign'], ['news_global', 'en', 'foreign']]);

  const fingerprint = await db.get('smartClusters', { fingerprint: true });
  const second = await refresh.sync(null, 'news_global');
  assert.equal(second.skipped, true, JSON.stringify(second));
  assert.equal(second.clusterCount, first.clusterCount);
  assert.equal(workerCalls, 1);
  assert.equal(await db.get('smartRawArticles'), JSON.stringify(raw));
  assert.equal((await db.get('smartClusters', { fingerprint: true })).digest, fingerprint.digest);
});

test('clustering worker returns the same groups with article IDs in place of copied articles', async t => {
  const worker = new Worker(new URL('../smart-cluster-worker.js', import.meta.url));
  t.after(() => worker.terminate());
  const fixture = JSON.parse(await readFile(new URL('./fixtures/smart-refactor/input.json', import.meta.url), 'utf8'));
  const articles = fixture.articles.map(({ vector, ...item }) => ({ ...normalizeArticle(item), _status: 'NEW' }));
  const embeddingCache = Object.fromEntries(articles.map((article, index) => [
    embeddingCacheKey(article), Buffer.from(Float32Array.from(fixture.articles[index].vector).buffer).toString('base64')
  ]));
  const input = { type: 'cluster', mode: 'incremental-hnsw', articles, existingClusters: [], embeddingCache };
  const legacy = await requestClusterWorker(worker, input, () => {});
  const compact = await requestClusterWorker(worker, { ...input, compactResult: true }, () => {});
  for (const key of ['autoMergedClusters', 'ambiguousGroups']) {
    assert.deepEqual(compact[key], legacy[key].map(group => ({ ...group, articles: group.articles.map(getArticleId) })));
  }
});

test('embedding timing includes a main-loop stall spanning the worker stage end', async t => {
  const log = t.mock.method(console, 'log', () => {});
  const worker = new EventEmitter();
  const result = { autoMergedClusters: [], ambiguousGroups: [] };
  worker.postMessage = () => setImmediate(() => {
    const beforeStall = performance.now();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
    // A worker can finish and queue this message while the main loop is still blocked.
    worker.emit('message', { type: 'embeddingsTiming', timing: {
      startedAt: beforeStall + 15,
      endedAt: beforeStall + 70,
      durationMs: 55,
      workerDelayMs: 10,
      longestSync: { label: 'attachVectors', ms: 2 }
    } });
    worker.emit('message', { type: 'result', result });
  });
  assert.deepEqual(await requestClusterWorker(worker, {}, () => {}), result);
  const line = log.mock.calls.find(call => call.arguments[0].includes('stage=embeddings'))?.arguments[0];
  assert.match(line, /durationMs=55 maxEventLoopDelayMs=\d+ mainThreadCpuMs=\d+ workerMaxEventLoopDelayMs=10 longestWorkerSync=attachVectors:2\.0ms/);
  assert.ok(Number(line.match(/maxEventLoopDelayMs=(\d+)/)[1]) >= 145, line);
});

test('A/B/P/Q/R/S refresh, deterministic resolution, failure retention and explicit rebuild', async t => {
  const oldWebEnabled = process.env.GEMINI_WEB_ENABLED;
  process.env.GEMINI_WEB_ENABLED = 'false';
  const oldFetch = global.fetch, oldEnabled = process.env.ANTIGRAVITY_ENABLED, oldKey = process.env.GEMINI_API_KEY;
  process.env.ANTIGRAVITY_ENABLED = 'false'; delete process.env.GEMINI_API_KEY;
  const values = {}; let failPersistence = false, workerCalls = 0, aiCalls = 0, ambiguity = false, workerLinks;
  let articles = [{link:'https://fixture.test/one', title:'NASA launches Artemis rocket from Kennedy Space Center', content:'NASA launched Artemis from Kennedy Space Center.',pubDate:new Date().toISOString()}];
  const commits = [], stages = [];
  const db = {
    get: async (key, options) => values[key] === undefined ? null : options?.type === 'json' ? JSON.parse(values[key]) : values[key],
    put: async (key, value) => {values[key]=value;},
    updateMany: async (keys, update) => {
      const current = Object.fromEntries(keys.map(key => [key, JSON.parse(values[key] ?? 'null')]));
      Object.assign(values, update(current));
    },
    putMany: async changes => { if (failPersistence && changes.smartClusters) throw new Error('fixture persistence failure'); commits.push(changes); Object.assign(values,changes); }
  };
  const worker = new EventEmitter();
  worker.postMessage = message => {
    assert.equal(message.compactResult, true);
    workerCalls++;
    workerLinks = message.articles.map(article => article.link);
    queueMicrotask(()=>worker.emit('message',{type:'result',result:{
      autoMergedClusters:message.articles.map((article,index)=>({id:String(index),articles:[getArticleId(article)],established:article._status==='UNCHANGED'})),
      ambiguousGroups:ambiguity ? [{articles:message.articles.map(getArticleId)}] : [],
      metrics:{embeddingsGenerated:message.articles.filter(a=>a._status!=='UNCHANGED').length}
    }}));
  };
  global.fetch = async (url, options) => {
    if (String(url).endsWith('/api/chat')) {aiCalls++; return {ok:true,json:async()=>({message:{content:'broken'}})};}
    return {ok:true,text:async()=>'<rss><item /></rss>'};
  };
  const engine=createSmartNewsEngine({db,helpers:{fastParseRSS:()=>({items:articles})},clusterWorkerFactory:()=>worker});
  try {
    const sources=await engine.getSourceSettings();
    values.smartSources=JSON.stringify(sources.map((source,index)=>({...source,enabled:index===0})));
    const category=sources[0].category;
    const progress=p=>stages.push(p.stage);
    let result=await engine.sync(progress,category);
    assert.equal(result.ok,true,result.error); assert.equal(commits.length,1);
    assert.equal(JSON.parse(values.smartClusteringCounters).embeddingsGenerated, result.metrics.embeddingsGenerated);

    assert.equal(aiCalls,0,'no model is ever called');

    const initialAiCalls=aiCalls;
    const firstSnapshot=values.smartClusters, firstVersion=values.smartClusterVersion;

    stages.length=0;
    result=await engine.sync(progress,category);

    assert.equal(result.skipped,true,JSON.stringify(result));
    assert.equal(workerCalls,1);
    assert.equal(aiCalls,initialAiCalls);

    assert.equal(result.metrics.embeddingsGenerated,0);
    assert.equal(values.smartClusters,firstSnapshot);
    assert.ok(!stages.includes('smart-resolve'));
    assert.ok(!stages.includes('smart-embeddings'));

    await engine.getStatus();
    assert.equal(workerCalls,1);
    assert.equal(aiCalls,initialAiCalls);

    result=await engine.sync(progress,category,{forceRebuild:true});
    assert.equal(result.ok,true,result.error);assert.equal(result.metrics.rebuildReason,'explicit_force_rebuild');assert.equal(workerCalls,2);
    values.smartClusteringAlgorithmVersion='incompatible-old-policy';
    result=await engine.sync(progress,category);
    assert.equal(result.ok,true,result.error);assert.equal(result.metrics.rebuildReason,'clustering_policy_version_changed');assert.equal(workerCalls,3);
    const validSnapshot=values.smartClusters, validVersion=values.smartClusterVersion, validCommits=commits.length;
    articles.push({...articles[0],link:'https://fixture.test/two',title:'NASA plans next Artemis rocket launch'});ambiguity=true;
    result=await engine.sync(progress,category);

    assert.equal(result.ok,true,result.error);
    // The ambiguous group is resolved deterministically: without strong shared evidence the articles stay separate.
    assert.equal(aiCalls,0);
    assert.ok(stages.includes('smart-resolve'));
    assert.equal(commits.length,validCommits+1);
    assert.notEqual(values.smartClusters,validSnapshot);assert.notEqual(values.smartClusterVersion,validVersion);
    assert.equal(result.metrics.ambiguousGroups,1);assert.equal(result.metrics.ambiguousGroupsResolved,0);
    assert.equal(result.metrics.mergedComponentPairs,0);assert.equal(result.metrics.unresolvedAmbiguousGroups,1);
    assert.equal(JSON.parse(values.smartClusters).length,2,'both articles are published, each exactly once');
    assert.equal(JSON.parse(values.smartDeferredReviewGroups).groups.length,0);
    const deferredSnapshot=values.smartClusters, deferredVersion=values.smartClusterVersion, deferredWorkerCalls=workerCalls;
    result=await engine.sync(progress,category);
    assert.equal(result.ok,true,result.error);assert.equal(result.skipped,true,JSON.stringify(result));
    assert.equal(workerCalls,deferredWorkerCalls);

    // An unchanged refresh performs no additional work.
    assert.equal(aiCalls,0);

    assert.equal(values.smartClusters,deferredSnapshot);
    assert.equal(values.smartClusterVersion,deferredVersion);
    ambiguity=false;failPersistence=true;
    result=await engine.sync(progress,category,{forceRebuild:true});
    assert.equal(result.ok,false);assert.equal(values.smartClusters,deferredSnapshot);assert.equal(values.smartClusterVersion,deferredVersion);
    assert.notEqual(firstVersion,undefined);

    failPersistence = false;
    const lead = { ...articles[0], link: 'https://fixture.test/camau', title: 'Tôn vinh bản sắc văn hóa ở Cà Mau' };
    const member = { ...articles[0], link: 'https://fixture.test/festival', title: 'Cà Mau khai mạc lễ hội tôm' };
    const hiddenCluster = {
      ...lead, clusterId: 'camau', isCluster: true, smartCategory: category,
      verification: { method: 'test' }, relatedArticles: [{ ...member, smartCategory: category }],
    };
    values.smartClusters = JSON.stringify([...JSON.parse(values.smartClusters), hiddenCluster]);
    values.blockedArticleKeywords = JSON.stringify(['tôn vinh bản sắc văn hóa']);
    articles.push(lead, member);
    result = await engine.sync(progress, category, { forceRebuild: true });
    assert.equal(result.ok, true, result.error);
    assert.ok(workerLinks.length);
    assert.ok(!workerLinks.includes(lead.link) && !workerLinks.includes(member.link));
    const snapshot = JSON.parse(values.smartClusters);
    const retained = snapshot.find(cluster => cluster.clusterId === hiddenCluster.clusterId);
    assert.equal(retained?.link, lead.link);
    assert.deepEqual(retained.relatedArticles.map(article => article.link), [member.link]);
    assert.ok(!snapshot.some(cluster => cluster.link === member.link));

    const log = t.mock.method(console, 'log');
    articles[0] = { ...articles[0], content: `${articles[0].content} The mission reached its planned orbit.` };
    result = await engine.sync(progress, category);
    assert.equal(result.ok, true, result.error);
    assert.equal(result.skipped, undefined);
    assert.equal(result.metrics.unchangedArticles, 1);
    assert.equal(result.metrics.modifiedArticles, 1);
    assert.equal(result.metrics.newArticles, 0);
    const gate = log.mock.calls.find(call => call.arguments[0] === '[CONTENT FILTER] Smart heavy-work gate');
    assert.equal(JSON.parse(gate.arguments[1]).previousSkipped, 0);
    const steps = log.mock.calls.map(call => call.arguments[0]).filter(line =>
      typeof line === 'string' && line.startsWith('[SMART RESOLVE STEPS]')
    );
    assert.equal(steps.length, 1);
    assert.match(steps[0], /rebind=.*reviewPrep=.*warm=.*prune=.*resolver=.*relationships=.*snapshot=.*inputs=.*longestSync=\w+:[\d.]+ms$/);

    const beforePolicyChange = workerCalls;
    values.smartAiConfig = values.smartAiConfig.replace('deterministic-resolver-v2', 'deterministic-resolver-v1');
    result = await engine.sync(progress, category);
    assert.equal(result.ok, true, result.error);
    assert.equal(result.skipped, undefined);
    assert.equal(result.metrics.unchangedArticles, 2);
    assert.equal(result.metrics.rebuildReason, null);
    assert.equal(workerCalls, beforePolicyChange + 1);
    assert.equal((await engine.sync(progress, category)).skipped, true);
    assert.equal(workerCalls, beforePolicyChange + 1);
  } finally {
    global.fetch=oldFetch;
    if(oldWebEnabled===undefined)delete process.env.GEMINI_WEB_ENABLED;else process.env.GEMINI_WEB_ENABLED=oldWebEnabled;
    if(oldEnabled===undefined)delete process.env.ANTIGRAVITY_ENABLED;else process.env.ANTIGRAVITY_ENABLED=oldEnabled;
    if(oldKey===undefined)delete process.env.GEMINI_API_KEY;else process.env.GEMINI_API_KEY=oldKey;
  }
});
