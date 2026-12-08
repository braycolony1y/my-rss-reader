import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { Worker } from 'node:worker_threads';
import { createSmartNewsEngine } from '../smart-news.js';
import { NormalizedSet, hasArticleState } from '../src/utils/article-utils.js';
import { getArticleId } from '../src/smart/articles/identity.js';
import { embeddingCacheKey } from '../src/smart/embeddings/index.js';
import { normalizeArticle } from '../src/smart/articles/normalize.js';
import { requestClusterWorker } from '../src/smart/clustering/worker-request.js';

test('missing article links never match URL state', () => {
  const state = new NormalizedSet(['https://a/x', undefined]);
  assert.equal(state.has(undefined), false);
  assert.equal(state.has(''), false);
  assert.equal(hasArticleState(state, { articleKey: 'k' }), false);
  assert.equal(hasArticleState(new Set([undefined, '']), { articleKey: 'k' }), false);
  assert.equal(hasArticleState(state, { originalLink: 'https://a/x/' }), true);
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
