import { measureLoopStage } from '../observability/loop-gap.js';
import { randomUUID } from 'node:crypto';
import { rm, stat } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { boundedWorkerOptions, hasWorkerHeadroom } from '../observability/memory-budget.js';
import { isSmartRefreshActive, registerStoriesBuilder } from '../smart/refresh/coordination.js';
import { classicRankingMode } from './config.js';
import { readMany } from '../database/read-many.js';
import { rankingIdentity, storyRankingAged, storyRankingMaxStaleMs } from './story-ranking-file.js';
import { prepareStorySections, sweepRankingTemps } from './story-snapshot.js';
import { createStoryViews } from './story-views.js';

const SMART_REFRESH = 'STORIES_SMART_REFRESH';
const BUILD_HEAP_MB = 768;

async function abortable(work, signal) {
    let interrupt;
    try {
        return await Promise.race([work, new Promise((resolve, reject) => {
            interrupt = () => reject(signal.reason);
            if (signal.aborted) interrupt();
            else signal.addEventListener('abort', interrupt, { once: true });
        })]);
    } finally {
        signal.removeEventListener('abort', interrupt);
    }
}

function createRankingReader(rankingFile, mode, onInvalid) {
    let worker, ready, sequence = 0;
    const pending = new Map();
    function start() {
        if (worker) return worker;
        const instance = new Worker(new URL('./story-view-worker.js', import.meta.url), {
            ...boundedWorkerOptions(512), workerData: { rankingFile, mode }
        });
        worker = instance;
        const started = Promise.withResolvers();
        ready = started.promise;
        ready.catch(() => {});
        function fail(error) {
            if (worker !== instance) return;
            worker = undefined;
            started.reject(error);
            for (const task of pending.values()) task.finish(error);
        }
        instance.on('error', fail);
        instance.on('exit', code => fail(Error(`Stories reader exited (${code})`)));
        instance.on('message', ({ ready, invalid, id, result, error }) => {
            if (ready) {
                started.resolve();
                if (!pending.size) instance.unref();
            } else if (invalid) onInvalid(invalid);
            else {
                const task = pending.get(id);
                if (task?.reload) {
                    measureLoopStage('stories.reload-receive', () => task.finish(error && Error(error), result));
                } else task?.finish(error && Error(error), result);
            }
        });
        return instance;
    }
    function request(type, query, signal) {
        signal?.throwIfAborted();
        const instance = start(), id = ++sequence;
        return new Promise((resolve, reject) => {
            const cancel = () => {
                instance.postMessage({ id, type: 'cancel' });
                finish(signal.reason);
            };
            const finish = (error, result) => {
                pending.delete(id);
                signal?.removeEventListener('abort', cancel);
                if (!pending.size) instance.unref();
                if (error) reject(error);
                else resolve(result);
            };
            const reload = type === 'refresh' || type === 'clear';
            pending.set(id, { finish, reload });
            signal?.addEventListener('abort', cancel, { once: true });
            instance.ref();
            try {
                if (reload) measureLoopStage('stories.reload-send', () => instance.postMessage({ id, type, query }));
                else instance.postMessage({ id, type, query });
            }
            catch (error) { finish(error); }
        });
    }
    return {
        page: (query, signal) => request('page', query, signal),
        ready() { start(); return ready; },
        refresh: signal => request('refresh', undefined, signal),
        clear: () => worker && request('clear'),
        close: () => worker?.terminate()
    };
}

async function buildFile(input, signal) {
    signal.throwIfAborted();
    const temporary = `${input.rankingFile}.tmp-${randomUUID()}`;
    const worker = new Worker(new URL('./story-build-worker.js', import.meta.url), {
        ...boundedWorkerOptions(BUILD_HEAP_MB), workerData: { ...input, temporary }
    });
    let abort;
    try {
        return await new Promise((resolve, reject) => {
            abort = () => reject(signal.reason);
            signal.addEventListener('abort', abort, { once: true });
            worker.once('message', result => result.error ? reject(Error(result.error)) : resolve(result));
            worker.once('error', reject);
            worker.once('exit', code => reject(Error(`Stories builder exited (${code})`)));
        });
    } finally {
        signal.removeEventListener('abort', abort);
        await worker.terminate();
        for (const filename of [temporary, temporary + '-journal']) {
            await rm(filename, { force: true }).catch(error => {
                if (error.code !== 'ENOTDIR') console.warn('[STORIES RANKING] Temporary cleanup:', error.message);
            });
        }
    }
}

function createInMemorySource(db, vectors) {
    const reader = createStoryViews();
    let prior;
    async function build({ now, mode, maxAge }, signal) {
        let version = await db.get('smartClusterVersion') || '';
        let clusters, raw;
        for (;;) {
            signal.throwIfAborted();
            clusters = await db.get('smartClusters', { type: 'json', shared: true });
            raw = await db.get('smartRawArticles', { type: 'json', shared: true });
            const latest = await db.get('smartClusterVersion') || '';
            if (latest === version) break;
            version = latest;
        }
        if (prior?.metadata.version === version && prior.clusters === clusters && prior.raw === raw && prior.mode === mode &&
            !storyRankingAged(now, prior.metadata.now, maxAge)) return { metadata: prior.metadata, reused: true };
        const prepared = await prepareStorySections(clusters || [], raw || [], now, mode, vectors, signal);
        const sections = new Map();
        for (const destination of prepared.destinations) sections.set(destination, await prepared.build(destination));
        const metadata = { version, now, allSections: prepared.allSections };
        await reader.afterViews(() => {
            signal.throwIfAborted();
            measureLoopStage('stories.reload-install', () => reader.install({
                metadata, load: name => sections.has(name) && { section: sections.get(name), bytes: 0 }, close() {}
            }));
        });
        prior = { metadata, clusters, raw, mode };
        return { metadata };
    }
    return { reader: { page: reader.page, clear() { prior = undefined; return reader.afterViews(reader.clear); } }, build };
}

export function createStoriesRanking({ db, vectors, rankingFile, vectorFile, clock = Date.now, onBuilt, onBuildError,
    background = true, quietMs = 15000, minIntervalMs = 120000, refreshMs = 60000, retryMs = 15000,
    maxRetryMs = 15 * 60000, buildTimeoutMs = 180000, hasHeadroom = () => hasWorkerHeadroom(BUILD_HEAP_MB) } = {}) {
    const filename = db?.storiesSourceFilename;
    const output = rankingFile || (filename && `${filename}.stories-ranking`);
    const mode = classicRankingMode();
    const maxAge = storyRankingMaxStaleMs();
    const invalidFiles = new Set();
    const { reader, build } = filename
        ? { reader: createRankingReader(output, mode, invalid), build: (input, signal) =>
            buildFile({ ...input, filename, rankingFile: output, vectorFile }, signal) }
        : createInMemorySource(db, vectors);
    let enabled = false, closed = false, sweep, ageTimer, timer, running, controller;
    let generation = 0, completed = 0, urgent = 0, retryAt = 0, failures = 0;
    let lastBuildAt = -Infinity, firstWriteAt, lastWriteAt, computedAt, observedVersion, observedGeneration;
    const waiters = new Map();

    function invalid(identity) {
        if (invalidFiles.has(identity)) return;
        invalidFiles.add(identity);
        urgent = ++generation;
        if (enabled) schedule();
    }
    function changed() {
        if (!enabled || closed) return;
        lastWriteAt = Date.now();
        firstWriteAt ??= lastWriteAt;
        generation++;
        schedule();
    }
    const unsubscribe = background ? db?.onStoriesSourceChanged?.(changed) : undefined;

    async function prepareReader() {
        if (!filename) return;
        sweep ??= sweepRankingTemps(output).catch(error => {
            console.warn('[STORIES RANKING] Temporary cleanup:', error.message);
        });
        await Promise.all([sweep, reader.ready()]);
    }
    async function warmDefaultView() {
        if (!filename) return;
        await prepareReader();
        const { readStates, hiddenStates, blockedArticleKeywords } = await readMany(db,
            ['readStates', 'hiddenStates', 'blockedArticleKeywords'], { shared: true });
        const query = { destination: 'news_vietnam', requestedPage: 1, limit: 1, searchQuery: '',
            readStates: readStates || [], hiddenStates: hiddenStates || [], blockedKeywords: blockedArticleKeywords || [], unavailableUrls: [] };
        await reader.page({ ...query, hideRead: false });
        await reader.page({ ...query, hideRead: true });
    }
    function schedule(deferUntil = 0) {
        clearTimeout(timer);
        if (closed || running || completed >= generation) return;
        const coalescedUntil = urgent > completed ? 0 : Math.max(lastBuildAt + minIntervalMs,
            firstWriteAt == null ? 0 : Math.min(lastWriteAt + quietMs, firstWriteAt + refreshMs));
        const delay = Math.max(coalescedUntil, retryAt, deferUntil) - Date.now();
        if (delay <= 0) {
            if (isSmartRefreshActive() || (filename && !hasHeadroom())) schedule(Date.now() + retryMs);
            else run();
        } else {
            timer = setTimeout(schedule, delay);
            if (!waiters.size) timer.unref();
        }
    }
    function run() {
        const target = generation;
        const started = performance.now();
        firstWriteAt = lastWriteAt = undefined;
        const attempt = controller = new AbortController();
        const timeout = setTimeout(() => attempt.abort(Error('Stories builder timed out')), buildTimeoutMs);
        timeout.unref();
        const unregister = registerStoriesBuilder(() => {
            attempt.abort(Object.assign(Error('Stories build deferred for Smart refresh'), { code: SMART_REFRESH }));
            return running;
        });
        running = Promise.resolve().then(async () => {
            try {
                await abortable(prepareReader(), attempt.signal);
                for (const identity of invalidFiles) {
                    const current = await stat(output).catch(error => {
                        if (error.code !== 'ENOENT') throw error;
                    });
                    if (current && rankingIdentity(current) === identity) await rm(output);
                    invalidFiles.delete(identity);
                }
                const work = build({ now: clock(), maxAge, mode: filename ? mode : classicRankingMode() }, attempt.signal);
                // The file worker must exit before releasing the Smart lease.
                const result = await (filename ? work : abortable(work, attempt.signal));
                attempt.signal.throwIfAborted();
                await reader.refresh?.(attempt.signal);
                if (!result.reused) lastBuildAt = Date.now();
                computedAt = result.metadata.now;
                completed = target;
                retryAt = failures = 0;
                if (filename && !result.reused) console.info('[STORIES RANKING]', JSON.stringify({
                    version: result.metadata.version, wallMs: Math.round(performance.now() - started),
                    inputMs: Math.round(result.inputMs), scoringAndWriteMs: Math.round(result.scoringAndWriteMs),
                    comparisons: result.metadata.comparisons
                }));
                for (const [wanted, resolve] of waiters) {
                    if (wanted > completed) break;
                    waiters.delete(wanted);
                    resolve(result);
                }
                onBuilt?.(result);
            } catch (error) {
                if (!closed && error.code !== SMART_REFRESH) {
                    const delay = Math.min(maxRetryMs, retryMs * 2 ** failures++);
                    retryAt = Date.now() + delay;
                    console.warn('[STORIES RANKING]', error.message);
                    onBuildError?.(error, delay);
                }
            } finally {
                clearTimeout(timeout);
                unregister();
                controller = null;
                running = null;
                schedule();
            }
        });
    }
    function enable() {
        if (enabled || closed) return;
        enabled = true;
        if (background) {
            ageTimer = setInterval(checkAge, refreshMs);
            ageTimer.unref();
        }
    }
    function checkAge() {
        if (completed === generation && storyRankingAged(clock(), computedAt, maxAge)) {
            generation++;
            schedule();
        }
    }
    function waitFor(target) {
        if (closed || target <= completed) return Promise.resolve();
        const { promise, resolve } = Promise.withResolvers();
        const prior = waiters.get(target);
        waiters.set(target, value => { prior?.(value); resolve(value); });
        schedule();
        return promise;
    }
    return {
        prepareReader,
        warmDefaultView,
        start() {
            enable();
            if (!generation) urgent = ++generation;
            return waitFor(generation);
        },
        refresh() {
            enable();
            urgent = ++generation;
            return waitFor(urgent);
        },
        observe(version) {
            enable();
            if (!generation) urgent = ++generation;
            else if (!unsubscribe && background && observedVersion !== undefined && observedVersion !== version &&
                observedGeneration === generation) changed();
            if (!completed && !running && !timer) schedule();
            observedVersion = version;
            observedGeneration = generation;
        },
        async page(query, signal) {
            const result = await reader.page(query, signal);
            if (background && storyRankingAged(clock(), result.rankingComputedAt, maxAge) &&
                (result.rankingVersion == null || result.rankingComputedAt === computedAt)) checkAge();
            return { ...result, rankingStale: result.rankingVersion == null || result.rankingVersion !== query.latestVersion ||
                storyRankingAged(clock(), result.rankingComputedAt, maxAge) || (generation > 1 && completed !== generation) };
        },
        async clear() {
            await reader.clear();
            if (!filename) changed();
        },
        async close() {
            closed = true;
            unsubscribe?.();
            clearTimeout(timer);
            clearInterval(ageTimer);
            controller?.abort(Error('Stories ranking closed'));
            await running;
            for (const resolve of waiters.values()) resolve();
            waiters.clear();
            await reader.close?.();
        },
    };
}
