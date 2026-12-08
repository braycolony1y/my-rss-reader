import { MessageChannel, Worker } from 'node:worker_threads';
import { statSync } from 'node:fs';
import { createDatabaseTransactionQueue } from '../transaction-queue.js';
import { createRevisionCache } from './revision-cache.js';
import { runStorageMaintenance } from './background-maintenance.js';
import { traceEvent } from '../../diagnostics/article-trace.js';
import { createYielder } from '../../utils/yield-budget.js';
import { ARTICLE_KEYS, SMART_GENERATION_ARRAYS, SMART_PREFILTER_RECORDS } from './codec.js';
import { smartArrayBatches } from './smart-publication.js';
import { measureLoopStage, recordLoopStage } from '../../observability/loop-gap.js';

const BULK_READ_KEYS = new Set([...ARTICLE_KEYS, 'smartTopPrefilterState', 'smartDeferredReviewGroups',
    'topStoriesPublished', 'smartProgressivePublication', 'storyBriefings', 'cacheIdentityLedger',
    '$cacheIdentityLedger.articles', '$cacheIdentityLedger.dismissals', 'cacheMembers', 'googleNewsUrlCache',
    'smartClusteringFailedAttempt', 'smartEditorialAssessmentCache', 'smartEventVerificationCache',
    'smartVerificationFailures']);
const STREAMED_SMART_ARRAYS = new Set(['smartClusters', 'smartRawArticles']);
const STORIES_INPUTS = new Set([...STREAMED_SMART_ARRAYS, 'smartClusterVersion']);

const TRACE_WAIT_MS = 50;
const SLOW_QUEUE_MS = 1000;
const SLOW_LOG_INTERVAL_MS = 10_000;
const READER_HEAP_SAMPLE_MS = 100;
const READER_HEAP_HEADROOM_MIB = 64;

const logKey = key => encodeURIComponent(String(key).toWellFormed());

// Keep surrogate pairs together when encoding each chunk to UTF-8.
async function prepareJsonTransfer(changes, keys, multipart = false) {
    const values = { ...changes }, transfer = [], encoder = new TextEncoder();
    const yielder = createYielder();
    for (const key of keys) {
        const parts = multipart ? values[key] : [values[key]];
        const slices = [];
        let size = 0;
        let carry = '';
        for (const part of parts) {
            if (typeof part !== 'string') throw TypeError('Expected serialized JSON for worker transfer');
            if (!part.length) continue;
            const json = carry + part;
            const last = json.charCodeAt(json.length - 1);
            const hasTrailingSurrogate = last >= 0xD800 && last <= 0xDBFF;
            const length = json.length - Number(hasTrailingSurrogate);
            carry = hasTrailingSurrogate ? json.slice(-1) : '';
            for (let offset = 0; offset < length;) {
                let end = Math.min(offset + 256 * 1024, length);
                const last = json.charCodeAt(end - 1);
                if (end < length && last >= 0xD800 && last <= 0xDBFF) end--;
                const slice = json.slice(offset, end);
                size += Buffer.byteLength(slice);
                slices.push(slice);
                offset = end;
                const pause = yielder.maybeYield('sizeSqliteJson');
                if (pause) await pause;
            }
        }
        if (carry) {
            size += Buffer.byteLength(carry);
            slices.push(carry);
        }
        // Use one transferable allocation so the worker can decode in place.
        const bytes = new Uint8Array(size);
        let written = 0;
        for (const slice of slices) {
            written += encoder.encodeInto(slice, bytes.subarray(written)).written;
            const pause = yielder.maybeYield('encodeSqliteJson');
            if (pause) await pause;
        }
        values[key] = bytes;
        transfer.push(bytes.buffer);
    }
    return { values, keys, transfer };
}

function collectTiming(diagnostics, timing) {
    if (!timing) return;
    diagnostics.workerMs += timing.workerMs;
    for (const [phase, ms] of Object.entries(timing.phases)) {
        diagnostics.phases[phase] = (diagnostics.phases[phase] ?? 0) + ms;
    }
    for (const [phase, ms] of Object.entries(timing.cpu ?? {})) {
        diagnostics.cpu[phase] = (diagnostics.cpu[phase] ?? 0) + ms;
    }
    for (const entry of timing.keys) {
        const total = diagnostics.keys.get(entry.key);
        if (!total) {
            diagnostics.keys.set(entry.key, entry);
            continue;
        }
        total.ms += entry.ms;
        total.rows += entry.rows;
        total.changed += entry.changed;
        total.deleted += entry.deleted;
        total.sideWrites += entry.sideWrites;
        total.bytes += entry.bytes;
    }
}

function createLaneQueue(lane, walPath) {
    let nextSlowLogAt = -Infinity;
    return createDatabaseTransactionQueue({ onSettled(timing, diagnostics, holderDiagnostics) {
        const { action, waitMs, runMs, depthAtEnqueue, holderAction, holderElapsedMs } = timing;
        let slowestHolderKey;
        if (waitMs >= TRACE_WAIT_MS && holderDiagnostics) {
            for (const entry of holderDiagnostics.keys.values()) {
                if (!slowestHolderKey || entry.ms > slowestHolderKey.ms) slowestHolderKey = entry;
            }
        }
        const key = slowestHolderKey?.key ?? holderDiagnostics?.collectionKeys?.[0];
        const holderKey = key === undefined ? undefined : logKey(key);
        if (waitMs >= TRACE_WAIT_MS) traceEvent('db.queue', {
            action, dbLane: lane, waitMs: Math.round(waitMs), runMs: Math.round(runMs), depthAtEnqueue, holderAction,
            holderElapsedMs: holderElapsedMs === undefined ? undefined : Math.round(holderElapsedMs), holderKey
        });
        if (waitMs < SLOW_QUEUE_MS && runMs < SLOW_QUEUE_MS) return;
        const now = performance.now();
        // A slow holder can produce a burst of wait-only warnings.
        if (runMs < SLOW_QUEUE_MS && now < nextSlowLogAt) return;
        nextSlowLogAt = now + SLOW_LOG_INTERVAL_MS;
        const workerMs = diagnostics?.workerMs ?? 0;
        const mainMs = Math.max(0, runMs - workerMs);
        const phases = Object.entries(diagnostics?.phases ?? {})
            .map(([phase, ms]) => `${phase}=${Math.round(ms)}`).join(',') || '-';
        const keys = [...(diagnostics?.keys.values() ?? [])].sort((a, b) => b.ms - a.ms).slice(0, 3)
            .map(({ key, ms, rows, changed, deleted, sideWrites, bytes }) =>
                `${logKey(key)}:${Math.round(ms)}ms/${rows}r/${changed}c/${deleted}d/${sideWrites}s/${bytes}b`).join(';') || '-';
        const encode = diagnostics?.encodeMs === undefined ? '' : ' encodeMs=' + Math.round(diagnostics.encodeMs);
        const cpu = Object.entries(diagnostics?.cpu ?? {})
            .map(([phase, ms]) => ' ' + phase + 'CpuMs=' + Math.round(ms)).join('');
        const prefix = `[DB QUEUE SLOW] action=${action} waitMs=${Math.round(waitMs)} runMs=${Math.round(runMs)} depth=${depthAtEnqueue} holder=${holderAction || '-'} holderElapsedMs=${holderElapsedMs === undefined ? '-' : Math.round(holderElapsedMs)}`;
        let walBytes;
        try { walBytes = statSync(walPath, { throwIfNoEntry: false })?.size ?? 0; }
        catch { walBytes = '-'; }
        console.warn(`${prefix} workerMs=${Math.round(workerMs)} mainMs=${Math.round(mainMs)} postMs=${Math.round(diagnostics?.postMs ?? 0)} phases=${phases} keys=${keys}${holderKey ? ` holderKey=${holderKey}` : ''} lane=${lane}${encode}${cpu} walBytes=${walBytes}`);
    } });
}

function createWorkerLane(options, lane, onFailure, beforeStart) {
    const queue = createLaneQueue(lane, `${options.filename}-wal`);
    const readOnly = lane !== 'writer';
    const heapLimitMiB = ['interactive', 'article-cache'].includes(lane) ? 128 : 384;
    const heapThresholdMiB = heapLimitMiB + READER_HEAP_HEADROOM_MIB;
    const heapThresholdBytes = heapThresholdMiB * 1024 * 1024;
    let monitorHeap = false;
    let worker, ready, sequence = 0, failure, closeAcknowledged = false, closed = false, stopping = false;
    let exitReason, restartTimer, finishBackoff, retryAt = 0, restartDelay = 100;
    const pending = new Map();
    function fail(error) {
        if (failure) return;
        failure = error;
        for (const callback of pending.values()) {
            clearTimeout(callback.heapTimer);
            callback.reject(error);
        }
        pending.clear();
        onFailure?.(error);
    }
    function recoverReader(error, started) {
        failure = ready = worker = undefined;
        if (performance.now() - started >= 30_000) restartDelay = 100;
        console.warn(`[SQLITE READER EXIT] ${error.message}${stopping ? '' : ` (restart in ${restartDelay} ms)`}`);
        if (stopping) return;
        retryAt = performance.now() + restartDelay;
        restartTimer = setTimeout(() => { void start().catch(() => {}); }, restartDelay);
        restartTimer.unref();
        restartDelay = Math.min(restartDelay * 2, 5000);
    }
    function start() {
        clearTimeout(restartTimer);
        return ready ??= (async () => {
            if (beforeStart) await beforeStart();
            const wait = retryAt - performance.now();
            if (wait > 0 && !stopping) {
                await new Promise(resolve => {
                    const timer = setTimeout(resolve, wait);
                    finishBackoff = () => { clearTimeout(timer); resolve(); };
                });
                finishBackoff = undefined;
            }
            if (readOnly && stopping) {
                throw Object.assign(Error(`SQLite ${lane} reader worker stopped before restart`),
                    { code: 'SQLITE_READER_EXIT' });
            }
            return new Promise((resolve, reject) => {
                const env = { ...process.env };
                delete env.NODE_TEST_CONTEXT;
                const started = performance.now();
                let instance;
                exitReason = undefined;
                try {
                    instance = worker = new Worker(new URL('./worker.js', import.meta.url), {
                        workerData: { ...options, lane }, env, execArgv: [],
                        resourceLimits: { maxOldGenerationSizeMb: heapLimitMiB }
                    });
                } catch (cause) {
                    if (!readOnly) { fail(cause); reject(cause); return; }
                    const error = Error(`SQLite ${lane} reader worker could not start: ${cause.message}`, { cause });
                    error.code = 'SQLITE_READER_EXIT';
                    recoverReader(error, started);
                    reject(error);
                    return;
                }
                const fatal = error => {
                    if (readOnly) exitReason ??= error;
                    else { fail(error); reject(error); }
                };
                instance.on('message', message => {
                    if (message.ready) {
                        monitorHeap = readOnly && message.heapSizeLimit > heapThresholdBytes;
                        instance.unref();
                        resolve();
                        return;
                    }
                    if (message.fatal) { fatal(Object.assign(Error(message.fatal.message), message.fatal)); return; }
                    const callback = pending.get(message.id);
                    if (!callback) return;
                    const beginStage = callback.action === 'begin' && callback.diagnostics.loopStage;
                    const deliveredAt = beginStage ? performance.now() : 0;
                    if (callback.action === 'close' && !message.error) closeAcknowledged = true;
                    clearTimeout(callback.heapTimer);
                    pending.delete(message.id);
                    if (!pending.size) instance.unref();
                    collectTiming(callback.diagnostics, message.timing);
                    if (message.error) callback.reject(Object.assign(Error(message.error.message), message.error));
                    else callback.resolve(message.result);
                    if (beginStage) recordLoopStage(beginStage + '.begin-delivery', deliveredAt);
                });
                instance.on('error', fatal);
                instance.on('exit', code => {
                    if (pending.size || (!closed && !closeAcknowledged)) {
                        if (!readOnly) {
                            const error = Error(`SQLite writer worker exited (${code}); a pending commit may be uncertain. It was not replayed.`);
                            error.code = 'SQLITE_WORKER_EXIT';
                            fatal(error);
                            return;
                        }
                        const reason = exitReason ? `: ${exitReason.message}` : '';
                        const error = Error(`SQLite ${lane} reader worker exited (${code})${reason}`, { cause: exitReason });
                        error.code = 'SQLITE_READER_EXIT';
                        fail(error);
                        reject(error);
                        recoverReader(error, started);
                    }
                });
            });
        })();
    }
    function sampleReaderHeap(instance, id, callback, overBudget = false) {
        callback.heapTimer = setTimeout(async () => {
            const heap = await instance.getHeapStatistics().catch(() => null);
            if (!heap || !pending.has(id)) return;
            const aboveThreshold = heap.used_heap_size > heapThresholdBytes;
            if (aboveThreshold && overBudget) {
                exitReason = Error(`used heap ${heap.used_heap_size} bytes exceeded the ${heapThresholdMiB} MiB reader threshold in two consecutive samples`);
                void instance.terminate().catch(() => {});
                return;
            }
            sampleReaderHeap(instance, id, callback, aboveThreshold);
        }, READER_HEAP_SAMPLE_MS).unref();
    }
    async function sendRequest(diagnostics, action, args = {}, transfer) {
        if (closed) throw Error('SQLite storage closed');
        await start();
        if (failure) throw failure;
        if (!worker) throw Error(`SQLite ${lane} worker is unavailable`);
        return new Promise((resolve, reject) => {
            const id = ++sequence;
            const callback = { resolve, reject, action, diagnostics };
            pending.set(id, callback);
            worker.ref();
            const started = performance.now();
            try {
                worker.postMessage({ id, action, args }, transfer);
                if (monitorHeap && action !== 'close') sampleReaderHeap(worker, id, callback);
            } catch (error) {
                pending.delete(id);
                if (!pending.size) worker.unref();
                reject(error);
            } finally {
                const ended = performance.now();
                diagnostics.postMs += ended - started;
                if (action === 'commit' && diagnostics.loopStage) {
                    recordLoopStage(diagnostics.loopStage + '.commit-send', started, ended);
                } else if (action === 'stageSmartRows') {
                    recordLoopStage('smart.stage-batch-send', started, ended);
                }
            }
        });
    }
    function run(action, operation, keys, encodeMs, priority, loopStage) {
        const diagnostics = { workerMs: 0, postMs: 0, phases: {}, keys: new Map(), cpu: {}, encodeMs, collectionKeys: keys, loopStage };
        return queue.run(() => operation((...args) => sendRequest(diagnostics, ...args)), { action, keys, diagnostics, priority });
    }
    const request = (action, args, keys = args?.key ? [args.key] : undefined) =>
        run(action, send => send(action, args), keys);
    return { start, queue, run, request, async close() {
        stopping = true;
        clearTimeout(restartTimer);
        finishBackoff?.();
        // Also acts as a barrier for requests queued before the worker starts.
        try {
            await queue.run(() => ready && !failure
                ? sendRequest({ workerMs: 0, postMs: 0, phases: {}, keys: new Map(), cpu: {} }, 'close') : undefined, { action: 'close' });
        } catch (error) {
            if (error.code !== 'SQLITE_READER_EXIT') throw error;
        } finally {
            closed = true;
            if (worker) await worker.terminate();
        }
    } };
}

export function createSqliteClient(options) {
    const cache = createRevisionCache({ maxBytes: (Number(process.env.RSS_SQLITE_CACHE_MB) || 48) * 1024 * 1024 });
    let failure, onFatal, upgrade, closing;
    const storiesListeners = new Set();
    function invalidateWrites(keys) {
        for (const key of keys) cache.invalidate(key);
        if (storiesListeners.size && keys.some(key => STORIES_INPUTS.has(key))) {
            for (const listener of storiesListeners) listener();
        }
    }
    function fail(error) {
        if (failure) return;
        failure = error;
        cache.clear();
        onFatal?.(error);
    }
    const writer = createWorkerLane({ ...options, smartGenerations: true }, 'writer', fail);
    const interactive = createWorkerLane(options, 'interactive', undefined, writer.start);
    const snapshot = createWorkerLane(options, 'snapshot', undefined, writer.start);
    const feed = createWorkerLane(options, 'feed', undefined, writer.start);
    const articleCache = createWorkerLane(options, 'article-cache', undefined, writer.start);
    const start = writer.start;
    const queue = writer.queue;
    const maintenanceAbort = new AbortController(), maintenanceTasks = new Set();
    function maintenanceRequest(action, settings = {}) {
        if (closing) return Promise.reject(Error('SQLite storage closing'));
        const task = runStorageMaintenance(options, action, settings, maintenanceAbort.signal);
        maintenanceTasks.add(task);
        task.then(() => maintenanceTasks.delete(task), () => maintenanceTasks.delete(task));
        return task;
    }
    let statistics = { storage: 'sqlite', writes: 0, unchanged: 0 };
    function readOperation(lane, action, operation, keys) {
        if (failure || closing) return Promise.reject(failure || Error('SQLite storage closing'));
        return lane.run(action, operation, keys);
    }
    const readRequest = (lane, action, args, keys) => readOperation(lane, action, request => request(action, args), keys);
    function rawValue(result) {
        if (result?.jsonChunks) {
            let value = '';
            for (const chunk of result.jsonChunks) {
                value += Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString('utf8');
            }
            result.value = value;
            delete result.jsonChunks;
        }
        return result?.value ?? null;
    }
    function decoded(result){const value=rawValue(result);return typeof value==='string' && (result.projection || result?.info?.encoding!=='native')?JSON.parse(value):value;}
    async function readArrayBatches(request, key, arrayField, revision) {
        const { port1, port2 } = new MessageChannel();
        const rows = [];
        port1.on('message', batch => {
            rows.push(...batch);
            port1.postMessage(null);
        });
        try {
            const result = await request('get', { key, batchPort: port2, arrayField, revision }, [port2]);
            if (result.streamed) {
                if (result.arrayField) result.value[result.arrayField] = rows;
                else result.value = rows;
            }
            return result;
        } finally {
            port1.close();
        }
    }
    const sharedStreams = new Map();
    function readSharedStream(key, revision, start) {
        const streamKey = JSON.stringify([key, revision]);
        const current = sharedStreams.get(streamKey);
        if (current) return current;
        const stream = start().finally(() => sharedStreams.delete(streamKey));
        sharedStreams.set(streamKey, stream);
        return stream;
    }

    async function read(key,opts={}) {
        const lane = opts.feed ? feed : opts.chunked || BULK_READ_KEYS.has(key) ? snapshot : interactive;
        const withInfo = async (info, get, stream) => {
            if(!info)return null;
            if(opts.fingerprint)return Object.freeze({digest:info.digest,
                readAsync:async()=>rawValue(await readRequest(lane, 'get', {key,revision:info.revision}, [key])),
                read(){throw Error('SQLite fingerprint materialization must be awaited');}});
            if(opts.type==='json'){
                const cached=cache.get(key,info.revision);
                if(cached!==undefined)return opts.shared?cached:structuredClone(cached);
            }
            const batchArray = (opts.chunked === true || STREAMED_SMART_ARRAYS.has(key)) && info.shape === 'array';
            const batchField = typeof opts.chunked === 'string' && info.shape === 'object' && info.encoding === 'json';
            const sharedStream = opts.type === 'json' && opts.shared && batchArray;
            const materialize = async () => {
                const result=opts.type==='json' && (batchArray || batchField)
                    ? await stream(batchField ? opts.chunked : undefined, sharedStream ? info.revision : undefined) : await get();
                const raw=rawValue(result);
                if(!raw)return null;
                if(opts.type!=='json')return raw;
                const value=decoded(result);
                if(opts.shared)cache.set(key,result.info.revision,value,
                    (result.bytes ?? (typeof raw==='string'?Buffer.byteLength(raw):JSON.stringify(raw).length))*2);
                return value;
            };
            return sharedStream ? readSharedStream(key, info.revision, materialize) : materialize();
        };
        if (lane === interactive) return readOperation(lane, 'get', async request =>
            withInfo(await request('info', { key }), () => request('get', { key })), [key]);
        const maxAttempts = 4;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            const info = await readRequest(interactive, 'info', { key });
            try {
                return await withInfo(info, () => readRequest(lane, 'get', { key }),
                    (field, revision) => readOperation(lane, 'get', request => readArrayBatches(request, key, field, revision), [key]));
            } catch (error) {
                if (error.code !== 'SQLITE_SNAPSHOT_CHANGED') throw error;
                if (attempt >= maxAttempts) throw Object.assign(
                    Error(`SQLite snapshot for "${key}" changed during all ${maxAttempts} read attempts`, { cause: error }),
                    { code: error.code });
            }
        }
    }
    async function readMany(keys,{shared=false,feedView=false}={}) {
        const hold = () => Object.fromEntries(keys.map(key => [key, cache.peek(key)]));
        const revisionsOf = held => Object.fromEntries(keys.filter(key => held[key]).map(key => [key, held[key].revision]));
        const held = hold();
        const deferKeys = keys.filter(key => BULK_READ_KEYS.has(key));
        // Keep the whole multi-key result in one WAL snapshot, even when the
        // interactive worker has to defer a bulk cache miss.
        const decodeResults = (results, retained) =>
            Object.fromEntries(keys.map(key=>{
                // Same contract as get(key,{type:'json'}): absent or empty is null.
                const result=results[key];if(!result?.info||(!result.cached&&!rawValue(result)))return [key,null];
                let value;
                if(result.cached)value=retained[key].value;
                else{
                    value=decoded(result);
                    if(value && typeof value==='object')cache.set(key,result.info.revision,value,
                        (result.bytes ?? (typeof result.value==='string'?Buffer.byteLength(result.value):JSON.stringify(value).length))*2);
                }
                return [key,shared?value:structuredClone(value)];
            }));
        const results = await readRequest(interactive, 'getMany', { keys, revisions: revisionsOf(held), deferKeys }, keys);
        if (results) return decodeResults(results, held);
        // A preceding cold tab may have filled the cache while this read was
        // queued. Materialize inside the lane so the next request can reuse it.
        return readOperation(feedView ? feed : snapshot, 'getMany', async request => {
            const retained = hold();
            const result = await request('getMany', { keys, revisions: revisionsOf(retained), fastFeed: feedView });
            return decodeResults(result, retained);
        }, keys);
    }
    async function mutate(action,keys,updater,{loopStage, ...writeOptions}={},readCurrent=true,encoded) {
        return writer.run(action,async request=>{
            const readKeys = readCurrent ? writeOptions.readKeys ?? keys : [];
            const transaction=await request('begin',{keys:readKeys,projections:writeOptions.readProjections});
            try{
                const decode = () => Object.fromEntries(readKeys.map(key => [key, decoded(transaction.values[key])]));
                const current = loopStage ? measureLoopStage(loopStage + '.decode', decode) : decode();
                const changes=encoded ? encoded.values : updater(current)||{};
                if(changes?.then){Promise.resolve(changes).catch(()=>{});throw TypeError('Database updater must be synchronous');}
                for(const key of Object.keys(changes))if(!keys.includes(key))throw Error(`Database updater wrote undeclared key: ${key}`);
                for(const key of Object.keys(changes))if(writeOptions.readProjections?.[key])throw Error(`Cannot replace projected collection: ${key}`);
                const writes = { ...changes };
                for (const [key, value] of Object.entries(writes)) {
                    const original = transaction.values[key];
                    if (original?.sameInputSafe && value === original.value) delete writes[key];
                }
                const result=await request('commit',{
                    token:transaction.token,changes:writes,options:writeOptions,transferJsonKeys:encoded?.keys
                },encoded?.transfer);
                invalidateWrites(result.changed);
                statistics={...statistics,...await request('stats')};
                return result;
            }catch(error){await request('rollback',{token:transaction.token}).catch(()=>{});throw error;}
        }, keys, encoded?.encodeMs, undefined, loopStage);
    }
    // Maintenance writes through a second connection (WAL: one writer, many
    // readers). While it runs, new writes wait here, before entering the FIFO
    // queue, so no save races that writer's lock/busy_timeout; reads keep
    // flowing through the queue against their WAL snapshot.
    let writeGate = null, admissionTail;
    const gated = (operation, prepare) => (...args) => {
        if (failure || closing) return Promise.reject(failure || Error('SQLite storage closing'));
        if (!prepare && !admissionTail && !writeGate) return operation(...args);
        const previous = admissionTail;
        const { promise, resolve } = Promise.withResolvers();
        admissionTail = promise;
        return (async () => {
            try {
                await previous;
                const started = performance.now();
                const encoded = prepare && await prepare(...args);
                if (encoded) encoded.encodeMs = performance.now() - started;
                while (writeGate) await writeGate;
                // Hold write admission only until enqueue, including when encoding
                // yields. Preserve call order without occupying the writer's FIFO.
                return prepare ? operation(...args, encoded) : operation(...args);
            } finally {
                if (admissionTail === promise) admissionTail = undefined;
                resolve();
            }
        })();
    };
    async function withWritesHeld(operation){
        while(writeGate)await writeGate;
        let release;writeGate=new Promise(resolve=>{release=resolve;});
        try{
            // Barrier: every write already queued (and its transaction) finishes.
            await queue.run(()=>undefined, { action: 'maintenanceBarrier' });
            return await operation();
        }finally{writeGate=null;release();}
    }
    const putJsonParts = gated((key, parts, opts, encoded) => mutate('put', [key], null, opts, false, encoded),
        (key, parts) => prepareJsonTransfer({ [key]: parts }, [key], true));
    const putMany = gated((changes, { transferJsonKeys, ...opts }, encoded) =>
        mutate('putMany', Object.keys(changes), () => changes, opts, false, encoded),
        (changes, { transferJsonKeys }) => transferJsonKeys?.length ? prepareJsonTransfer(changes, transferJsonKeys) : undefined);
    const smartStage = gated((action, args, keys) => writer.request(action, args, keys));
    let publicationTail = Promise.resolve(), generationSweep;
    function scheduleGenerationSweep() {
        if (generationSweep || closing || failure) return;
        generationSweep = setTimeout(async () => {
            generationSweep = undefined;
            try {
                if (await smartStage('sweepSmartGeneration', {})) scheduleGenerationSweep();
            } catch (error) {
                if (!closing) console.warn('[SMART STORAGE] Could not collect an inactive snapshot:', error.message);
            }
        }, 100);
        generationSweep.unref();
    }
    function publishSmart(changes, options) {
        const entries = Object.entries(changes);
        const staged = entries.filter(([key]) => SMART_GENERATION_ARRAYS.has(key));
        if (!staged.length) return putMany(changes, options);
        const keys = staged.map(([key]) => key);
        const metadata = Object.fromEntries(entries.filter(([key]) => !SMART_GENERATION_ARRAYS.has(key)));
        const metadataKeys = Object.keys(metadata);
        const publish = publicationTail.then(async () => {
            let baseline;
            for (let attempt = 1; ; attempt++) {
                const { id, snapshot } = await smartStage('startSmartGeneration',
                    { keys, metadataKeys, baseline }, keys);
                baseline ??= snapshot;
                try {
                    for (const [key, value] of staged) {
                        for await (const json of smartArrayBatches(value)) {
                            await smartStage('stageSmartRows', { id, key, json }, [key]);
                        }
                    }
                    return await gated(() => writer.run('publishSmartGeneration', async request => {
                        const result = await request('publishSmartGeneration', { id, metadata, options });
                        invalidateWrites(result.changed);
                        return result;
                    }, [...keys, ...metadataKeys]))();
                } catch (error) {
                    if (error.code !== 'SQLITE_SNAPSHOT_CHANGED' || attempt >= 4) throw error;
                } finally {
                    await smartStage('abandonSmartGeneration', { id }).catch(() => {});
                    scheduleGenerationSweep();
                }
            }
        });
        publicationTail = publish.catch(() => {});
        return publish;
    }
    const patchChildEntries = gated((args, keys) => writer.run('patchChildEntries', async request => {
        const result = await request('patchChildEntries', args);
        invalidateWrites(result.changed);
        return result;
    }, keys));
    // These commands only write user-owned collections. They can enter the
    // queue while unrelated Smart payloads are still being encoded.
    function foregroundWrite(action, args, keys) {
        if (failure || closing) return Promise.reject(failure || Error('SQLite storage closing'));
        if (writeGate) return writeGate.then(() => foregroundWrite(action, args, keys));
        return writer.run(action, async request => {
            const result = await request(action, args);
            if (result?.changed?.length) invalidateWrites(result.changed);
            return result;
        }, keys, undefined, true);
    }
    const api={
        get:read,
        applyArticleState: command => foregroundWrite('applyArticleState', command,
            command.list === 'readStates' && command.forceAdd
                ? ['readStates', 'savedStates', 'boardStates', 'googleNewsUrlCache']
                : [command.list, 'googleNewsUrlCache']),
        bumpRecentRead: async (link, at) => (await foregroundWrite('bumpRecentRead', { link, at }, ['recentReadAt'])).value,
        changeBlockedKeywords: command => foregroundWrite('changeBlockedKeywords', command, ['blockedArticleKeywords', 'blockedKeywordToneAliases']),
        getMany:readMany,
        collectionRevisions: keys => readRequest(interactive, 'revisions', { keys }, keys),
        storiesSourceFilename: options.filename,
        onStoriesSourceChanged(listener) {
            storiesListeners.add(listener);
            return () => storiesListeners.delete(listener);
        },
        put:gated((key,value,opts={})=>mutate('put',[key],()=>({[key]:value}),opts,false)),
        putJsonParts(key, parts, opts = {}) {
            return SMART_GENERATION_ARRAYS.has(key) ? publishSmart({ [key]: parts.join('') }, opts) : putJsonParts(key, parts, opts);
        },
        putSmartPrefilter(filterVersion, parts) {
            return publishSmart({ [SMART_PREFILTER_RECORDS]: parts.join(''),
                smartTopPrefilterState: JSON.stringify({ filterVersion, records: { $sqliteCollection: SMART_PREFILTER_RECORDS } }) }, {});
        },
        putMany(changes, { stageSmartSnapshot = false, ...options } = {}) {
            return stageSmartSnapshot ? publishSmart(changes, options) : putMany(changes, options);
        },
        updateMany:gated((...args)=>mutate('updateMany',...args)),
        findArticles:(key,query={})=>readRequest(
            query.links || query.normalizedLinks || query.limit != null ? interactive : snapshot,
            'findArticles', {key,options:query}, [key]),
        getEntries:(key,ids)=>readRequest(interactive, 'getEntries', {key,ids}, [key]),
        getChildEntries:(key,ids,selection={})=>readRequest(interactive, 'getChildEntries', {key,ids,selection}, [key]),
        getCacheLedgerPending:()=>readRequest(snapshot, 'getCacheLedgerPending'),
        getExpiredCacheDismissals:now=>readRequest(interactive, 'getExpiredCacheDismissals', {now}),
        patchChildEntries(key, patches, { fields = {}, writes = {}, maps = {}, arrays = {}, foreground, ...options } = {}) {
            const args = { key, patches, fields, writes, maps, arrays, options };
            const keys = [key, ...Object.keys(writes), ...Object.keys(maps), ...Object.keys(arrays)];
            if (foreground) return foregroundWrite('patchChildEntries', args, keys);
            return patchChildEntries(args, keys);
        },
        patchEntries:gated((key,values,remove=[])=>writer.run('patchEntries',async request=>{
            const result=await request('patchEntries',{key,values,remove});
            if(result.changed)invalidateWrites([key]);
            return result;
        })),
        repairGoogleNewsUrls:gated(destinations=>writer.run('repairGoogleNewsUrls',async request=>{
            const result=await request('repairGoogleNewsUrls',{destinations});
            invalidateWrites(result.changed);
            return result;
        })),
        keys:()=>readRequest(interactive, 'keys'),
        async backup(opts={}){await start();return maintenanceRequest('backup',opts);},
        // compact=false stops after the row phase; the VACUUM phase (which
        // holds writes for up to about a minute on a 1 GB file) runs later.
        async optimizeStorage({compact=true}={}){
            return upgrade ||= (async()=>{
                await start();
                const progress=await maintenanceRequest('prepareUpgrade');
                if(progress.complete||closing)return progress;
                // Drain outstanding writes and hold new ones until the rewrite/
                // VACUUM finishes. No save races the second writer's
                // busy_timeout and no uncertain mutation is replayed.
                // Two short holds (rows, then VACUUM) instead of one long one.
                const rows=await withWritesHeld(()=>closing?{deferred:true}:maintenanceRequest('upgrade',{phase:'rows'}));
                if(rows.complete||rows.deferred||closing||!compact)return rows;
                const done=await withWritesHeld(()=>closing?{deferred:true}:maintenanceRequest('upgrade',{phase:'compact'}));
                // Integrity after VACUUM, read-only and outside the hold.
                if(done.complete&&!closing)done.integrity=(await maintenanceRequest('check')).integrity;
                return done;
            })().finally(()=>{upgrade=null;});
        },
        async check(){await start();return maintenanceRequest('check');},
        // Backup (with a full integrity_check of its snapshot) first, unheld.
        // A failed backup never skips pruning; its error is reported after.
        async maintenance(){
            await start();
            let backup,backupError;
            try{backup=await maintenanceRequest('backup');}catch(error){backupError=error;}
            const result=await withWritesHeld(()=>closing?{deferred:true}:maintenanceRequest('maintenance'));
            if(backupError)throw Object.assign(backupError,{maintenance:result});
            // integrity: the backup's full integrity_check of the same database.
            return {...result,integrity:'ok',backup};
        },
        cacheGet:path=>readRequest(articleCache, 'cacheGet', {path}),
        cacheInfo:path=>readRequest(interactive, 'cacheInfo', {path}),
        cacheInfoMany:paths=>readRequest(interactive, 'cacheInfoMany', {paths}),
        cacheList:prefix=>readRequest(snapshot, 'cacheList', {prefix}),
        cachePut:(path,json)=>foregroundWrite('cachePut',{path,json}, [`cache:${path}`]),
        cacheRemove:path=>foregroundWrite('cacheRemove',{path}, [`cache:${path}`]),
        close() {
            return closing ??= (async () => {
                clearTimeout(generationSweep);
                maintenanceAbort.abort(Error('SQLite storage closing'));
                await Promise.allSettled([...maintenanceTasks]);
                await publicationTail;
                await admissionTail;
                while (writeGate) await writeGate;
                try {
                    // Release any read snapshots before the writer's final checkpoint.
                    const readers = await Promise.allSettled([interactive.close(), snapshot.close(), feed.close(), articleCache.close()]);
                    await writer.close();
                    const error = readers.find(result => result.status === 'rejected');
                    if (error) throw error.reason;
                } finally { cache.clear(); }
            })();
        },
    };
    async function initialize() {
        await start();
        scheduleGenerationSweep();
        await Promise.all([interactive, feed].map(async lane => {
            try { await lane.start(); }
            catch (error) { if (error.code !== 'SQLITE_READER_EXIT') throw error; }
        }));
    }
    return {api,initialize,onFatal:handler=>{onFatal=handler;},releaseParsedCache:()=>cache.clear(),
        resourceState:()=>({...cache.state(),...statistics,persistentValues:{entries:statistics.collections||0,bufferedEntries:0,utf8Bytes:0,unbufferedStringChars:0},transactions:queue.state(),readTransactions:{interactive:interactive.queue.state(),snapshot:snapshot.queue.state(),feed:feed.queue.state(),articleCache:articleCache.queue.state()}})};
}
