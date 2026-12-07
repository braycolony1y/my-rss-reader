import { once } from 'node:events';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { createSqliteDatabaseStore } from '../../../src/database/sqlite/store.js';
import { classicRankingMode } from '../../../src/ranking/config.js';
import { storyRankingMaxStaleMs } from '../../../src/ranking/story-ranking-file.js';

// Run from a disposable directory with an independently copied reader.sqlite
// and a marker. The app's production startup, timers and network are disabled.
const root = process.cwd();
await fs.access(path.join(root, '.isolated-tab-replay'));
const filename = path.join(root, 'reader.sqlite');
const scenario = process.argv[2];
const staged = process.argv.includes('--staged');
const warmSharedFeed = process.argv.includes('--warm-shared-feed');
if (!['quiet', 'smart-write', 'stories-build'].includes(scenario)) throw Error('Invalid replay scenario');
process.env.ANTIGRAVITY_ENABLED = 'false';
process.env.ADMIN_PASSWORD = randomUUID();
process.env.RSS_AUTH_LEGACY_COOKIE = 'allow';
const { createApplication } = await import('../../../src/app.js');
const localFetch = globalThis.fetch;
globalThis.fetch = async () => new Response('', { status: 503 });
const fixture = new DatabaseSync(filename, { readOnly: true });
const feed = fixture.prepare("SELECT json_extract(payload,'$.url') AS url,category FROM feeds WHERE collection='feeds' AND category IS NOT NULL ORDER BY position LIMIT 1").get();
const mappings = fixture.prepare("SELECT value FROM preferences WHERE collection='userPreferences' AND row_key='boardFolderMappings'").get()?.value;
const folder = Object.values(JSON.parse(mappings || '{}'))[0];
const board = fixture.prepare("SELECT link FROM boards WHERE collection='boardStates' ORDER BY position DESC LIMIT 1").get()?.link;
const selectArticles = fixture.prepare('SELECT link,title FROM articles WHERE collection=? ORDER BY position LIMIT 20');
const articles = selectArticles.all('articles');
const story = selectArticles.get('smartClusters');
const lastLinks = (table, collection, limit) => fixture.prepare(`SELECT link FROM ${table}
    WHERE collection=? ORDER BY position DESC LIMIT ?`).all(collection, limit).map(row => row.link);
const storedRead = lastLinks('reading_states', 'readStates', 11);
const storedSaved = lastLinks('reading_states', 'savedStates', 1)[0];
const storedBoard = lastLinks('boards', 'boardStates', 2)[1];
const storedHidden = lastLinks('reading_states', 'hiddenStates', 1)[0];
const cachedThread = fixture.prepare(`SELECT url FROM cache_files WHERE deleted=0 AND source_deleted=0
    AND url LIKE 'https://voz.vn/t/%' AND version=62 AND bytes BETWEEN 10000 AND 70000 ORDER BY cached_at DESC LIMIT 1`).get()?.url;
fixture.close();
if (!feed || !folder || !board || articles.length < 20 || !story || !cachedThread) throw Error('Incomplete replay fixture');

const started = performance.now();
const databaseStore = createSqliteDatabaseStore({ root, filename });
const application = await createApplication({ databaseStore, sessionDataDir: root, warmFeedViews: process.env.REPLAY_FEED_PREWARM !== '0' });
const db = databaseStore.env.RSS_DATA;
const cache = application.cache;
const replayArticle = await cache.getLastKnownCachedArticle(cachedThread);
if (!replayArticle?.content) throw Error('Missing replay article cache entry');
if (!await cache.cacheArticleResult(cachedThread, replayArticle)) throw Error('Could not refresh the isolated cache fixture');
const server = application.app.listen(0, '127.0.0.1');
await once(server, 'listening');
const startupMs = Math.round(performance.now() - started);
const origin = 'http://127.0.0.1:' + server.address().port;
const lag = monitorEventLoopDelay({ resolution: 10 });
lag.enable();
let backgroundActive = false;
let background;
let buildWorker;
const measurements = [];
let workingScenario;
async function measure(name, endpoint, body, method = body ? 'POST' : 'GET') {
    const overlap = backgroundActive;
    const start = performance.now();
    const response = await localFetch(origin + endpoint, {
        method, headers: { Cookie: 'auth=true', 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(90000)
    });
    const bytes = (await response.arrayBuffer()).byteLength;
    if (!response.ok) throw Error(name + ' returned ' + response.status);
    measurements.push({ phase: workingScenario, name, overlap, completedDuringBackground: backgroundActive,
        ms: Math.round(performance.now() - start), bytes, timing: response.headers.get('server-timing') });
}
async function measureCache(name, operation) {
    const start = performance.now(), overlap = backgroundActive;
    if (!await operation()) throw Error(`${name} did not use the cache fixture`);
    measurements.push({ phase: workingScenario, name, overlap, completedDuringBackground: backgroundActive,
        ms: Math.round(performance.now() - start) });
}
async function articleCacheActions() {
    // The lookup follows a pending same-URL writer to exercise the live wait chain.
    const operation = measureCache('article cache write', () => cache.cacheArticleResult(cachedThread, {
        ...replayArticle, title: `${replayArticle.title} (isolated replay)`
    }));
    await Promise.all([operation, measureCache('article cache lookup', () => cache.getCachedArticle(cachedThread))]);
}
const getTab = (name, type = name, value = '') => measure(name, '/api/data?' + new URLSearchParams({
    filterType: type, filterValue: value, ...(name === 'today' && workingScenario === 'first visit' ? {} : { lean: '1' })
}));
async function tabs() {
    for (const name of ['today', 'recent', 'saved', 'board', 'hidden', 'hot_today', 'hot_week', 'views_today', 'views_week']) {
        await getTab(name);
    }
    await getTab('board folder', 'board', folder);
    await getTab('category', 'category', feed.category);
    await getTab('feed', 'feed', feed.url);
}
const toggle = (name, list, link, forceAdd = true) =>
    measure(name, '/api/toggle', { list, link, forceAdd, forceRemove: !forceAdd });
const batch = (name, links, forceAdd) => measure(name, '/api/toggle-batch', {
    list: 'readStates', links, forceAdd, forceRemove: !forceAdd
});
const originalKeywords = await db.get('blockedArticleKeywords', { type: 'json' }) || [];
if (!originalKeywords.length) throw Error('Missing pre-existing keyword fixture');
const keywordPath = '/api/content-filter-settings';
const manual = 'isolated replay keyword', feedback = 'isolated story keyword';
const keywordRequest = (name, { add = [], remove = [], legacy }) => measure(name,
    staged ? `${keywordPath}/changes/v1` : keywordPath,
    staged ? { add, remove } : { keywords: legacy });
async function actions(concurrent = false) {
    // Use disjoint links for removals so every action can independently enter
    // a writer that is already busy without racing its own setup request.
    const jobs = [
        () => toggle('mark read', 'readStates', articles[0].link),
        () => batch('batch read', articles.slice(1, 11).map(article => article.link), true),
        () => batch('undo batch', storedRead.slice(1), false),
        () => toggle('undo read', 'readStates', storedRead[0], false),
        () => toggle('read later', 'savedStates', articles[11].link),
        () => toggle('undo read later', 'savedStates', storedSaved, false),
        () => toggle('save to board', 'boardStates', articles[12].link),
        () => toggle('undo board save', 'boardStates', storedBoard, false),
        () => measure('board folder change', '/api/board-cache/folder', { article: board, folder: 'Replay folder', compact: true }),
        () => toggle('dislike', 'hiddenStates', story.link),
        () => toggle('undo dislike', 'hiddenStates', storedHidden, false),
        () => measure('keyword settings read', keywordPath),
        () => keywordRequest('add keyword', { add: [manual], legacy: [...originalKeywords, manual] }),
        () => keywordRequest('dislike with keyword', { add: [feedback], legacy: [...originalKeywords, manual, feedback] }),
        () => keywordRequest('remove keyword', { remove: [originalKeywords[0]], legacy: [...originalKeywords.slice(1), manual, feedback] }),
        () => measure('recently read', '/api/recently-read', { link: articles[13].link })
    ];
    if (concurrent) await Promise.all(jobs.map(job => job()));
    else for (const job of jobs) await job();
    await getTab('today after keyword', 'today');
}

try {
    if (scenario === 'quiet') {
        workingScenario = 'first visit';
        await tabs();
        workingScenario = 'repeat';
        await tabs();
        await actions();
        await articleCacheActions();
    } else {
        if (warmSharedFeed) {
            // Fill the shared feed projection as production startup does.
            // The personal and Forum tabs still do their first visit under load.
            workingScenario = 'first visit';
            await getTab('today');
            measurements.length = 0;
        }
        workingScenario = scenario;
        if (scenario === 'smart-write') {
            const [clusters, raw, inputs, links, prefilter] = await Promise.all([
                db.get('smartClusters', { type: 'json', shared: true }),
                db.get('smartRawArticles', { type: 'json', shared: true }),
                db.get('smartClusteringInputs', { type: 'json', shared: true }),
                db.get('smartCandidateLinks', { type: 'json', shared: true }),
                db.get('smartTopPrefilterState', { type: 'json', chunked: 'records' })
            ]);
            // Force ~2,600 cluster record updates and a prefilter state update.
            const next = clusters.map((cluster, i) => i < 2600 ? { ...cluster, replay: 1 } : cluster);
            const writes = { smartClusters: JSON.stringify(next), smartRawArticles: JSON.stringify(raw),
                smartClusteringInputs: JSON.stringify(inputs.map((entry, i) => i < 150 ? { ...entry, replay: 1 } : entry)),
                smartCandidateLinks: JSON.stringify(links.map((link, i) => i < 150 ? `${link}#isolated-replay` : link)),
                smartClusterVersion: 'isolated-replay' };
            const records = prefilter.records.map((record, i) => i < 10 ? { ...record, replay: 1 } : record);
            const prefilterParts = [JSON.stringify({ ...prefilter, records })];
            const stagedRecords = staged && [JSON.stringify(records)];
            background = () => Promise.all([
                db.putMany(writes, { stageSmartSnapshot: staged,
                    transferJsonKeys: ['smartClusters', 'smartRawArticles', 'smartClusteringInputs', 'smartCandidateLinks'] }),
                staged ? db.putSmartPrefilter(prefilter.filterVersion, stagedRecords)
                    : db.putJsonParts('smartTopPrefilterState', prefilterParts)
            ]);
        } else {
            const rankingFile = path.join(root, 'replay-ranking');
            background = () => new Promise((resolve, reject) => {
                const now = Date.now();
                buildWorker = new Worker(new URL('../../../src/ranking/story-build-worker.js', import.meta.url), {
                    workerData: { filename, rankingFile, temporary: rankingFile + '.tmp', mode: classicRankingMode(),
                        now, maxAge: storyRankingMaxStaleMs(), vectorFile: path.join(root, 'vectors.sqlite') }
                });
                buildWorker.once('message', result => result.error ? reject(Error(result.error)) : resolve(result));
                buildWorker.once('error', reject);
                buildWorker.once('exit', code => code && reject(Error('Stories worker exited ' + code)));
            });
        }
        const work = background;
        // Exclude construction of simulated write inputs from HTTP-loop timing.
        await new Promise(resolve => setTimeout(resolve, 25));
        lag.reset();
        const workloadStarted = performance.now();
        backgroundActive = true;
        background = Promise.resolve(work()).then(() => Math.round(performance.now() - workloadStarted))
            .finally(() => { backgroundActive = false; });
        background.catch(() => {});
        if (scenario === 'smart-write') {
            const expected = staged ? 'stageSmartRows' : 'putMany';
            const deadline = performance.now() + 30000;
            while (backgroundActive && databaseStore.getResourceState().transactions.active?.action !== expected
                && performance.now() < deadline) await wait(5);
            if (!backgroundActive || performance.now() >= deadline) throw Error('Did not observe the Smart writer before replay');
        }
        await Promise.all([tabs(), actions(true), articleCacheActions()]);
    }
    const backgroundMs = typeof background?.then === 'function' ? await background : null;
    await new Promise(resolve => setImmediate(resolve));
    console.log('REPLAY_RESULTS ' + JSON.stringify({
        scenario, warmSharedFeed, startupMs, backgroundMs, maxLoopMs: Math.round(lag.max / 1e6), measurements
    }));
} finally {
    await buildWorker?.terminate();
    if (typeof background?.then === 'function') await background.catch(() => {});
    lag.disable();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await databaseStore.close();
    await application.worker?.terminate?.();
    process.exitCode ??= 0;
}
process.exit(process.exitCode);
