import { checkpointSqlite } from './checkpoints.js';
import { parentPort, workerData } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { getHeapStatistics } from 'node:v8';
import { createRepository, measureCollection } from './repository.js';
import { createCacheFiles } from './cache-files.js';
import { openSqlite } from './connection.js';
import { ARTICLE_KEYS, SMART_GENERATION_ARRAYS, SMART_PREFILTER_RECORDS } from './codec.js';
import { articleStateChanges, blockedKeywordChanges, BLOCKED_KEYWORD_TONE_ALIASES, ARTICLE_STATE_LISTS, ARTICLE_STATE_LIMIT, RECENT_READ_LIMIT } from '../user-state.js';
import { normalizeStateUrl } from '../../utils/state-url.js';

const readOnly = workerData.lane !== 'writer' && Boolean(workerData.lane);
const READ_ACTIONS = new Set(['info', 'revisions', 'get', 'getMany', 'findArticles', 'getEntries', 'getChildEntries',
    'getCacheLedgerPending', 'getExpiredCacheDismissals', 'keys', 'cacheGet', 'cacheInfo', 'cacheInfoMany', 'cacheList', 'close']);
const STREAM_ROWS = 512;
const STREAM_BYTES = 1024 * 1024;
function streamTimeout(name, fallback) {
    const ms = Number(process.env[name]);
    return ms > 0 && ms <= 2 ** 31 - 1 ? ms : fallback;
}
const STREAM_IDLE_TIMEOUT_MS = streamTimeout('RSS_SQLITE_STREAM_IDLE_TIMEOUT_MS', 30_000);
const STREAM_TIMEOUT_MS = streamTimeout('RSS_SQLITE_STREAM_TIMEOUT_MS', 600_000);

let db,repository,transaction,timer,cacheFiles,checkpointTimer,optimizeTimer;
let googleNewsArticleId;
const generations = new Map();
const smartRepairKeys = [...SMART_GENERATION_ARRAYS].filter(key => ARTICLE_KEYS.has(key));
const smartRepairSpans = new Map();
let lastActivity=Date.now();
const rollback=()=>{if(db?.isTransaction)db.exec('ROLLBACK');transaction=null;clearTimeout(timer);};
const descriptor=key=>repository.info(key)||null;
function smartRevision(key) {
    const info = descriptor(key);
    return info && { name: info.name, revision: info.revision };
}
function sameSmartRevision(left, right) {
    return left?.name === right?.name && left?.revision === right?.revision;
}
function readSnapshot(operation){
    const own=!db.isTransaction;if(own)db.exec('BEGIN');
    try{
        const result=operation();if(own)db.exec('COMMIT');return result;
    }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
}
function writeTransaction(operation) {
    db.exec('BEGIN IMMEDIATE');
    try {
        const result = operation();
        db.exec('COMMIT');
        return result;
    } catch (error) {
        rollback();
        throw error;
    }
}
function readResult(key, info, timing, describeInput, transfer) {
    if (transfer && info?.encoding === 'json' && info.shape !== 'scalar') {
        return { info, ...repository.transferCollection(key, info, timing, transfer) };
    }
    const result = { info };
    result.value = repository.read(key, timing, describeInput ? result : undefined);
    return result;
}
function get(key,revision,keyTimings, forUpdate = false, transfer){
    return readSnapshot(()=>measureCollection(keyTimings,key,timing=>{
        const info=descriptor(key);
        if(revision!=null&&info?.revision!==revision){const error=Error('Ranking input changed before materialization');error.code='SQLITE_SNAPSHOT_CHANGED';throw error;}
        return readResult(key, info, timing, forUpdate, transfer);
    }));
}
async function getArrayBatches(key, port, arrayField, revision, { phases, keys }, transfer) {
    const started = performance.now();
    const timing = { key, ms: 0, rows: 0, changed: 0, deleted: 0, sideWrites: 0, bytes: 0 };
    const abort = new AbortController();
    const deadline = started + STREAM_TIMEOUT_MS;
    let idleDeadline = started + STREAM_IDLE_TIMEOUT_MS;
    let deadlineTimer;
    const nextDeadline = () => Math.min(deadline, idleDeadline);
    const timeout = () => {
        const limit = deadline <= idleDeadline ? `${STREAM_TIMEOUT_MS} ms total`
            : `${STREAM_IDLE_TIMEOUT_MS} ms without an acknowledgement`;
        abort.abort(Object.assign(Error(`SQLite snapshot stream for ${key} exceeded ${limit}`),
            { code: 'SQLITE_STREAM_TIMEOUT' }));
    };
    const armDeadline = () => {
        clearTimeout(deadlineTimer);
        deadlineTimer = setTimeout(timeout, Math.ceil(nextDeadline() - performance.now()));
    };
    armDeadline();
    port.once('close', () => abort.abort(Error('SQLite snapshot stream port closed')));
    const checkDeadline = () => {
        const now = performance.now();
        if (now >= nextDeadline()) timeout();
        abort.signal.throwIfAborted();
        return now;
    };
    try {
        db.exec('BEGIN');
        const info = descriptor(key);
        if (revision != null && info?.revision !== revision) {
            throw Object.assign(Error('SQLite collection changed before streaming'), { code: 'SQLITE_SNAPSHOT_CHANGED' });
        }
        const field = info?.shape === 'object' && arrayField && repository.arrayField(key,arrayField);
        if (!field && info?.shape !== 'array') {
            const result = readResult(key, info, timing, false, transfer);
            checkDeadline();
            db.exec('COMMIT');
            return result;
        }

        // Materialize the ordered rows in one SQLite snapshot. Wait for the
        // receiver before creating another batch so neither isolate queues
        // a second copy of the corpus.
        let batch = [], batchBytes = 0;
        async function sendBatch() {
            checkDeadline();
            const ack = once(port, 'message', { signal: abort.signal });
            port.postMessage(batch);
            batch = [];
            batchBytes = 0;
            await ack;
            idleDeadline = checkDeadline() + STREAM_IDLE_TIMEOUT_MS;
            armDeadline();
        }
        for (const { value, bytes } of field ? field.elements : repository.entries(key)) {
            if (batch.length && (batch.length === STREAM_ROWS || batchBytes + bytes > STREAM_BYTES)) await sendBatch();
            batch.push(value);
            batchBytes += bytes;
            timing.bytes += bytes + 1;
            timing.rows++;
        }
        if (batch.length) await sendBatch();
        checkDeadline();
        db.exec('COMMIT');
        const bytes = timing.bytes + (timing.rows ? 1 : 2);
        return { info, streamed: true, value: field ? field.value : undefined,
            arrayField: field ? arrayField : undefined,
            bytes: field ? bytes + field.bytes : bytes };
    } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw abort.signal.reason ?? error;
    } finally {
        clearTimeout(deadlineTimer);
        keys.push(timing);
        phases.read = timing.ms = performance.now() - started;
        port.close();
    }
}
function measurePhase(phases, name, operation, cpu) {
    const started = performance.now();
    const cpuStart = cpu && process.threadCpuUsage();
    try {
        return operation();
    } finally {
        phases[name] = performance.now() - started;
        if (cpuStart) {
            const { user, system } = process.threadCpuUsage(cpuStart);
            cpu[name] = (user + system) / 1000;
        }
    }
}
async function dispatch(action,args,{ phases, keys, cpu }, transfer) {
    if (readOnly && !READ_ACTIONS.has(action)) throw Error('Write action sent to read-only SQLite worker');
    if(transaction && !['commit','rollback'].includes(action))throw Error('SQLite transaction in progress');
    lastActivity=Date.now();
    if(action==='info')return measureCollection(keys,args.key,()=>descriptor(args.key));
    if (action === 'revisions') return readSnapshot(() => args.keys.map(key => descriptor(key)?.revision ?? null));
    if(action==='getMany')return measurePhase(phases,'read',()=>readSnapshot(()=>{
        const descriptors = new Map(args.deferKeys?.map(key => [key, descriptor(key)]));
        for (const [key, info] of descriptors) {
            if (info && args.revisions?.[key] !== info.revision) return null;
        }
        return Object.fromEntries(args.keys.map(key=>[
            key, measureCollection(keys,key,timing=>{
                const info = descriptors.has(key) ? descriptors.get(key) : descriptor(key);
                if(info&&args.revisions?.[key]===info.revision)return {info,cached:true};
                if (args.fastFeed && key === 'articles' && info?.shape === 'array' && info.encoding === 'json') {
                    const result = repository.transferFlatArticles(info, timing, transfer);
                    if (result) return { info, ...result };
                }
                return readResult(key, info, timing, false, transfer);
            })
        ]));
    }));
    if(action==='get')return args.batchPort ? getArrayBatches(args.key,args.batchPort,args.arrayField,args.revision,{phases,keys},transfer)
        : measurePhase(phases,'read',()=>get(args.key,args.revision,keys,false,transfer));
    if(action==='begin'){
        measurePhase(phases,'begin',()=>db.exec('BEGIN IMMEDIATE'));transaction=randomUUID();
        timer=setTimeout(()=>rollback(),30000);timer.unref();
        try {
            const values = args.keys.length ? measurePhase(phases,'read',()=>{
                const values = Object.create(null);
                for (const key of args.keys) {
                    const projection = args.projections?.[key];
                    if (projection === 'links') values[key] = measureCollection(keys,key,timing=>{
                        const info=descriptor(key), value=repository.serializedLinkProjection(key, info, timing);
                        timing.bytes = value?.length ?? 0;
                        return {info,value,projection:true};
                    });
                    else if (projection?.stateList) {
                        const state = values[projection.stateList]?.value;
                        const links = typeof state === 'string' ? JSON.parse(state) : state || [];
                        const incoming = projection.links;
                        const wrappers = links.length + incoming.length > projection.limit
                            ? [...new Set([...links, ...incoming].map(normalizeStateUrl).filter(link => googleNewsArticleId(link)))]
                            : [];
                        values[key] = { value: wrappers.length
                            ? measureCollection(keys, key, timing => repository.mapEntries(key, wrappers, timing)) : {} };
                    } else values[key] = get(key, undefined, keys, true);
                }
                return values;
            }) : {};
            return {token:transaction,values};
        } catch(error){measurePhase(phases,'rollback',rollback);throw error;}
    }
    if(action==='rollback'){if(args.token===transaction)rollback();return;}
    if (action === 'startSmartGeneration') {
        const id = randomUUID();
        const { baseline } = args;
        const generation = writeTransaction(() => {
            const snapshot = new Map([...args.keys, ...args.metadataKeys].map(key => [key, smartRevision(key)]));
            if (baseline) {
                // A repair keeps the publication and increments its revision in place.
                // Keep the original baseline so a later replacement cannot be replayed over.
                for (const [key, prior] of baseline) {
                    const current = snapshot.get(key);
                    if (sameSmartRevision(prior, current)) continue;
                    const span = smartRepairSpans.get(key);
                    if (span && prior && prior.name === current?.name && prior.revision >= span.from
                        && sameSmartRevision(current, span.after)) continue;
                    throw Object.assign(Error(`Smart collection ${key} was replaced while staging`),
                        { code: 'SQLITE_SNAPSHOT_CHANGED' });
                }
            }
            return {
                stages: new Map(args.keys.map(key => [key, repository.startGeneration(key, id)])),
                metadata: args.metadataKeys.map(key => [key, snapshot.get(key)?.revision]),
                snapshot
            };
        });
        generations.set(id, generation);
        return Object.hasOwn(args, 'baseline') ? { id, snapshot: generation.snapshot } : id;
    }
    if (action === 'stageSmartRows') {
        const stage = generations.get(args.id)?.stages.get(args.key);
        if (!stage) throw Error('Unknown Smart staging collection');
        const values = JSON.parse(args.json);
        return writeTransaction(() => measureCollection(keys, args.key, timing => repository.addGenerationRows(stage, values, timing)));
    }
    if (action === 'publishSmartGeneration') {
        const generation = generations.get(args.id);
        if (!generation) throw Error('Unknown Smart publication');
        try {
            return writeTransaction(() => {
                const changed = [];
                for (const [key, revision] of generation.metadata) {
                    if (descriptor(key)?.revision !== revision) {
                        throw Object.assign(Error(`Smart metadata ${key} changed while staging`), { code: 'SQLITE_SNAPSHOT_CHANGED' });
                    }
                }
                for (const stage of generation.stages.values()) {
                    if (repository.activateGeneration(stage, args.options)) changed.push(stage.key);
                }
                for (const [key, value] of Object.entries(args.metadata)) {
                    const updated = key === 'smartTopPrefilterState' && generation.stages.has(SMART_PREFILTER_RECORDS)
                        ? repository.activatePrefilterEnvelope(args.id, value, args.options, keys)
                        : repository.write(key, value, args.options, keys);
                    if (updated) changed.push(key);
                }
                return { changed };
            });
        } finally {
            generations.delete(args.id);
        }
    }
    if (action === 'abandonSmartGeneration') return generations.delete(args.id);
    if (action === 'sweepSmartGeneration') {
        const active = new Set([...generations.values()].flatMap(({ stages }) => [...stages.values()].map(stage => stage.storage)));
        return writeTransaction(() => repository.discardGenerationBatch(active));
    }
    if(action==='commit'){
        if(args.token!==transaction)throw Error('Expired SQLite transaction token');
        try{
            const changed = measurePhase(phases,'commit',()=>{
                const changed = [];
                for (const key of Object.keys(args.changes)) {
                    const transferred = args.transferJsonKeys?.includes(key);
                    const value = args.changes[key];
                    if (transferred) delete args.changes[key];
                    if (repository.write(key, value, args.options, keys, undefined, transferred)) changed.push(key);
                }
                return changed;
            }, cpu);
            measurePhase(phases,'commitSql',()=>db.exec('COMMIT'), cpu);
            transaction=null;clearTimeout(timer);return {changed};
        }catch(error){measurePhase(phases,'rollback',rollback);throw error;}
    }
    if(action==='findArticles')return readSnapshot(()=>measureCollection(keys,args.key,timing=>{
        const value = repository.findArticles(args.key,args.options);
        timing.rows = value.length;
        return value;
    }));
    if(action==='getEntries')return readSnapshot(()=>measureCollection(keys,args.key,timing=>repository.mapEntries(args.key,args.ids,timing)));
    if(action==='getChildEntries')return measurePhase(phases,'read',()=>readSnapshot(()=>
        repository.getChildEntries(args.key,args.ids,args.selection,keys)));
    if(action==='getCacheLedgerPending')return measurePhase(phases,'read',()=>readSnapshot(()=>
        measureCollection(keys,'$cacheIdentityLedger.articles',repository.cacheLedgerPending)));
    if(action==='getExpiredCacheDismissals')return measurePhase(phases,'read',()=>readSnapshot(()=>
        measureCollection(keys,'$cacheIdentityLedger.dismissals',timing=>repository.expiredCacheDismissals(args.now,timing))));
    if(action==='patchChildEntries'){
        const { key, patches, fields, writes, maps = {}, arrays = {}, options = {} } = args;
        if ([...Object.keys(writes), ...Object.keys(maps), ...Object.keys(arrays)].some(name=>name===key || name.startsWith(`$${key}.`)))
            throw Error('Related writes cannot replace the patched parent or its children');
        measurePhase(phases,'begin',()=>db.exec('BEGIN IMMEDIATE'));
        try {
            for (const [name, digest] of Object.entries(options.expectedDigests ?? {})) {
                if ((descriptor(name)?.digest ?? null) !== digest) {
                    throw Object.assign(Error(`SQLite collection changed before patch: ${name}`), { code: 'SQLITE_SNAPSHOT_CHANGED' });
                }
            }
            const changed = measurePhase(phases,'commit',()=>{
                const onlyRelatedWrites = options.expectedDigests && !Object.keys(patches).length && !Object.keys(fields).length;
                const updated = onlyRelatedWrites ? [] : repository.patchChildEntries(key,patches,fields,keys);
                for (const [name,value] of Object.entries(writes)) {
                    if (repository.write(name,value,options,keys)) updated.push(name);
                }
                for (const [name, value] of Object.entries(maps)) {
                    if (measureCollection(keys, name, timing => repository.patchMap(name, value, [], timing, keys))) updated.push(name);
                }
                for (const [name, value] of Object.entries(arrays)) {
                    if (measureCollection(keys, name, timing => repository.patchOrderedArray(name, value, timing))) updated.push(name);
                }
                return updated;
            });
            measurePhase(phases,'commitSql',()=>db.exec('COMMIT'));
            return {changed};
        } catch(error){measurePhase(phases,'rollback',rollback);throw error;}
    }
    if (action === 'applyArticleState' || action === 'bumpRecentRead' || action === 'changeBlockedKeywords') {
        measurePhase(phases, 'begin', () => db.exec('BEGIN IMMEDIATE'));
        try {
            const result = measurePhase(phases, 'commit', () => {
                const readJson = key => {
                    const value = repository.read(key);
                    return typeof value === 'string' ? JSON.parse(value) : value;
                };
                if (action === 'bumpRecentRead') {
                    const { value, changed } = measureCollection(keys, 'recentReadAt', timing =>
                        repository.bumpRecentRead(args.link, args.at, RECENT_READ_LIMIT, timing));
                    return { value, changed: changed ? ['recentReadAt'] : [] };
                }
                if (action === 'changeBlockedKeywords') {
                    const key = 'blockedArticleKeywords';
                    const current = readJson(key) || [];
                    const previousAliases = readJson(BLOCKED_KEYWORD_TONE_ALIASES) || [];
                    const { keywords, added, aliases } = blockedKeywordChanges(current, args, previousAliases);
                    const changed = [];
                    for (const [name, before, after] of [[key, current, keywords], [BLOCKED_KEYWORD_TONE_ALIASES, previousAliases, aliases]]) {
                        if (JSON.stringify(before) !== JSON.stringify(after) &&
                            measureCollection(keys, name, timing => repository.patchOrderedArray(name, after, timing))) changed.push(name);
                    }
                    return { keywords, added, revision: descriptor(key)?.revision, changed };
                }
                const { list, links, forceAdd } = args;
                if (!ARTICLE_STATE_LISTS.includes(list)) throw Error('Invalid article state collection');
                const current = { [list]: readJson(list) || [] };
                if (list === 'readStates' && forceAdd) {
                    current.savedStates = readJson('savedStates');
                    current.boardStates = readJson('boardStates');
                }
                if (current[list].length + links.length > ARTICLE_STATE_LIMIT) {
                    const wrappers = [...new Set([...current[list], ...links].map(normalizeStateUrl).filter(link => googleNewsArticleId(link)))];
                    if (wrappers.length) current.googleNewsUrlCache = repository.mapEntries('googleNewsUrlCache', wrappers);
                }
                const { writes, changes, reordered } = articleStateChanges(current, args);
                const changed = Object.entries(writes).filter(([key, value]) => measureCollection(keys, key,
                    timing => repository.patchOrderedArray(key, value, timing))).map(([key]) => key);
                return { changes, reordered, changed };
            });
            measurePhase(phases, 'commitSql', () => db.exec('COMMIT'));
            return result;
        } catch (error) { measurePhase(phases, 'rollback', rollback); throw error; }
    }
    if(action==='patchEntries'){
        measurePhase(phases,'begin',()=>db.exec('BEGIN IMMEDIATE'));
        try {
            const changed = measurePhase(phases,'commit',()=>measureCollection(keys,args.key,timing=>
                repository.patchMap(args.key,args.values,args.remove,timing,keys)));
            measurePhase(phases,'commitSql',()=>db.exec('COMMIT'));
            return {changed};
        } catch(error){measurePhase(phases,'rollback',()=>db.exec('ROLLBACK'));throw error;}
    }
    if(action==='repairGoogleNewsUrls'){
        measurePhase(phases,'begin',()=>db.exec('BEGIN IMMEDIATE'));
        try {
            const before = new Map(smartRepairKeys.map(key => [key, smartRevision(key)]));
            const result = measurePhase(phases,'repairGoogleNewsUrls',()=>repository.repairGoogleNewsUrls(args.destinations,keys));
            const repairs = result.changed.filter(key => before.has(key)).map(key => [key, smartRevision(key)]);
            measurePhase(phases,'commitSql',()=>db.exec('COMMIT'));
            for (const [key, after] of repairs) {
                const prior = before.get(key);
                const span = smartRepairSpans.get(key);
                const from = sameSmartRevision(prior, span?.after) ? span.from : prior.revision;
                smartRepairSpans.set(key, { from, after });
            }
            return result;
        } catch(error){measurePhase(phases,'rollback',()=>db.exec('ROLLBACK'));throw error;}
    }
    if(action==='keys')return repository.keys();
    if(action==='cacheGet')return readSnapshot(()=>cacheFiles.get(args.path));
    if(action==='cacheInfo')return cacheFiles.info(args.path);
    if(action==='cacheInfoMany')return readSnapshot(() => cacheFiles.infoMany(args.paths));
    if(action==='cacheList')return cacheFiles.list(args.prefix);
    if(action==='cachePut')return cacheFiles.put(args.path,args.json);
    if(action==='cacheRemove')return cacheFiles.remove(args.path);
    if(action==='stats')return {storage:'sqlite',...repository.stats(),collections:db.prepare('SELECT count(*) n FROM collections').get().n};
    if(action==='backup')return (await import('./maintenance.js')).backupDatabase(db,workerData.root,args);
    if(action==='maintenance')return (await import('./maintenance.js')).maintainDatabase(db);
    if (action === 'close') {
        clearInterval(checkpointTimer);
        clearInterval(optimizeTimer);
        rollback();
        if (!readOnly) {
            db.exec('PRAGMA optimize');
            checkpointSqlite(db, { idle: true });
        }
        db.close();
        return;
    }
    throw Error('Unknown SQLite action');
}

try{
    db = readOnly
        ? openSqlite(workerData.filename, { readOnly, cacheKiB: workerData.lane === 'interactive' ? 2048 : 4096 })
        : await (await import('./migration.js')).ensureSqlite(workerData);
    repository = createRepository(db, { trackInput: !readOnly });
    cacheFiles = createCacheFiles(db);
    if (!readOnly) {
        // Load publisher repair rules before transactions can acquire the writer lock.
        ({ googleNewsArticleId } = await import('../../articles/google-news-decode.js'));
        await import('../../articles/google-news-repair.js');
        // Startup never advertises readiness until any requested verified backup exists.
        if (workerData.backupOnOpen) await (await import('./maintenance.js')).backupDatabase(db, workerData.root);
        checkpointTimer = setInterval(() => {
            try { checkpointSqlite(db, { idle: Date.now() - lastActivity >= 30000 }); }
            catch (error) { console.warn('[SQLITE CHECKPOINT]', error.message); }
        }, 30000);
        optimizeTimer = setInterval(() => {
            if (!db.isTransaction) {
                try { db.exec('PRAGMA optimize'); }
                catch (error) { console.warn('[SQLITE OPTIMIZE]', error.message); }
            }
        }, 30 * 60000);
        checkpointTimer.unref();
        optimizeTimer.unref();
    }
    parentPort.postMessage(readOnly
        ? { ready: true, heapSizeLimit: getHeapStatistics().heap_size_limit }
        : { ready: true });
    let queue=Promise.resolve();
    parentPort.on('message',message=>{
        queue=queue.then(async()=>{
            const timing = { workerMs: undefined, phases: {}, keys: [], cpu: {} };
            const started = performance.now();
            const finishTiming = () => {
                timing.workerMs = performance.now() - started;
                if (!Object.keys(timing.phases).length) timing.phases[message.action] = timing.workerMs;
                return timing;
            };
            try {
                const transfer = workerData.lane === 'snapshot' || workerData.lane === 'feed' ? [] : undefined;
                const result = await dispatch(message.action,message.args||{},timing,transfer);
                parentPort.postMessage({id:message.id,result,timing:finishTiming()}, transfer);
                if (message.action==='close') parentPort.close();
            } catch(error) {
                parentPort.postMessage({id:message.id,error:{message:error.message,code:error.code,stack:error.stack},
                    timing:timing.workerMs === undefined ? finishTiming() : timing});
            }
        });
    });
    parentPort.on('close',()=>{clearInterval(checkpointTimer);clearInterval(optimizeTimer);try{rollback();db.close();}catch{}});
}catch(error){parentPort.postMessage({fatal:{message:error.message,code:error.code,stack:error.stack}});parentPort.close();}
