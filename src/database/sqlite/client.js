import { Worker } from 'node:worker_threads';
import { createDatabaseTransactionQueue } from '../transaction-queue.js';
import { createRevisionCache } from './revision-cache.js';
import { runStorageMaintenance } from './background-maintenance.js';
import { traceEvent } from '../../diagnostics/article-trace.js';
import { createYielder } from '../../utils/yield-budget.js';

const TRACE_WAIT_MS = 50;
const SLOW_QUEUE_MS = 1000;
const SLOW_LOG_INTERVAL_MS = 10_000;

const logKey = key => encodeURIComponent(String(key).toWellFormed());

// Keep surrogate pairs together when encoding each chunk to UTF-8.
async function prepareJsonTransfer(changes, keys) {
    const values = { ...changes }, transfer = [], encoder = new TextEncoder();
    const yielder = createYielder();
    for (const key of keys) {
        if (typeof values[key] !== 'string' || !Object.hasOwn(changes, key)) throw TypeError('Expected serialized JSON for worker transfer');
        const json = values[key], chunks = [];
        let offset = 0;
        while (offset < json.length) {
            let end = Math.min(offset + 256 * 1024, json.length);
            const last = json.charCodeAt(end - 1);
            if (end < json.length && last >= 0xD800 && last <= 0xDBFF) end--;
            const chunk = encoder.encode(json.slice(offset, end));
            chunks.push(chunk);
            transfer.push(chunk.buffer);
            offset = end;
            const pause = yielder.maybeYield('encodeSqliteJson');
            if (pause) await pause;
        }
        values[key] = chunks;
    }
    return { values, keys, transfer };
}

function collectTiming(diagnostics, timing) {
    if (!timing) return;
    diagnostics.workerMs += timing.workerMs;
    for (const [phase, ms] of Object.entries(timing.phases)) {
        diagnostics.phases[phase] = (diagnostics.phases[phase] ?? 0) + ms;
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

export function createSqliteClient(options) {
    const cache=createRevisionCache({maxBytes:(Number(process.env.RSS_SQLITE_CACHE_MB)||48)*1024*1024});
    let nextSlowLogAt = -Infinity;
    const queue = createDatabaseTransactionQueue({ onSettled(timing, diagnostics, holderDiagnostics) {
        const { action, waitMs, runMs, depthAtEnqueue, holderAction, holderElapsedMs } = timing;
        let slowestHolderKey;
        if (waitMs >= TRACE_WAIT_MS && holderDiagnostics) {
            for (const entry of holderDiagnostics.keys.values()) {
                if (!slowestHolderKey || entry.ms > slowestHolderKey.ms) slowestHolderKey = entry;
            }
        }
        const holderKey = slowestHolderKey && logKey(slowestHolderKey.key);
        if (waitMs >= TRACE_WAIT_MS) traceEvent('db.queue', {
            action, waitMs: Math.round(waitMs), runMs: Math.round(runMs), depthAtEnqueue, holderAction,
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
        const prefix = `[DB QUEUE SLOW] action=${action} waitMs=${Math.round(waitMs)} runMs=${Math.round(runMs)} depth=${depthAtEnqueue} holder=${holderAction || '-'} holderElapsedMs=${holderElapsedMs === undefined ? '-' : Math.round(holderElapsedMs)}`;
        console.warn(`${prefix} workerMs=${Math.round(workerMs)} mainMs=${Math.round(mainMs)} postMs=${Math.round(diagnostics?.postMs ?? 0)} phases=${phases} keys=${keys}${holderKey ? ` holderKey=${holderKey}` : ''}`);
    } });
    let worker,ready,sequence=0,failure,closed=false,closeAcknowledged=false,onFatal;
    const pending=new Map();
    let upgrade,closing=false;
    const maintenanceAbort=new AbortController(),maintenanceTasks=new Set();
    function maintenanceRequest(action,settings={}){
        if(closing)return Promise.reject(Error('SQLite storage closing'));
        const task=runStorageMaintenance(options,action,settings,maintenanceAbort.signal);
        maintenanceTasks.add(task);
        task.then(()=>maintenanceTasks.delete(task),()=>maintenanceTasks.delete(task));
        return task;
    }
    let statistics={storage:'sqlite',writes:0,unchanged:0};
    function fail(error){const first=!failure;failure=error;cache.clear();for(const callback of pending.values())callback.reject(error);pending.clear();if(first)onFatal?.(error);}
    function start(){
        if(ready)return ready;
        ready=new Promise((resolve,reject)=>{
            const environment={...process.env};delete environment.NODE_TEST_CONTEXT;
            worker=new Worker(new URL('./worker.js',import.meta.url),{workerData:options,env:environment,
                execArgv:[],resourceLimits:{maxOldGenerationSizeMb:384}});
            worker.on('message',message=>{
                if(message.ready){if(!pending.size)worker.unref();resolve();return;}
                if(message.fatal){const error=Object.assign(Error(message.fatal.message),message.fatal);fail(error);reject(error);return;}
                const callback=pending.get(message.id);if(!callback)return;
                if(callback.action==='close'&&!message.error)closeAcknowledged=true;
                pending.delete(message.id);if(!pending.size)worker.unref();
                collectTiming(callback.diagnostics,message.timing);
                if(message.error)callback.reject(Object.assign(Error(message.error.message),message.error));else callback.resolve(message.result);
            });
            worker.on('error',error=>{fail(error);reject(error);});
            worker.on('exit',code=>{if(pending.size||(!closed&&!closeAcknowledged)){const error=Error(`SQLite worker exited (${code}); a pending commit may be uncertain. It was not replayed.`);error.code='SQLITE_WORKER_EXIT';fail(error);reject(error);}});
        });return ready;
    }
    async function sendRequest(diagnostics,action,args={},transfer) {
        if(failure)throw failure;if(closed)throw Error('SQLite storage closed');await start();if(failure)throw failure;
        return new Promise((resolve,reject)=>{
            const id=++sequence;
            pending.set(id,{resolve,reject,action,diagnostics});worker.ref();
            const started = performance.now();
            try {
                worker.postMessage({id,action,args},transfer);
            } catch (error) {
                pending.delete(id);
                if (!pending.size) worker.unref();
                reject(error);
            } finally {
                diagnostics.postMs += performance.now() - started;
            }
        });
    }
    function runQueued(action, operation, keys) {
        const diagnostics = { workerMs: 0, postMs: 0, phases: {}, keys: new Map() };
        return queue.run(() => operation((...args) => sendRequest(diagnostics, ...args), diagnostics.phases), { action, keys, diagnostics });
    }
    const runRequest = (action, args) => runQueued(action, request => request(action, args));
    const rawValue=result=>result?.value ?? null;
    function decoded(result){const value=rawValue(result);return typeof value==='string' && result?.info?.encoding!=='native'?JSON.parse(value):value;}
    async function read(key,opts={}) {
        return runQueued('get',async request=>{
            const info=await request('info',{key});if(!info)return null;
            if(opts.fingerprint)return Object.freeze({digest:info.digest,
                readAsync:async()=>rawValue(await runRequest('get',{key,revision:info.revision})),
                read(){throw Error('SQLite fingerprint materialization must be awaited');}});
            if(opts.type==='json'){
                const cached=cache.get(key,info.revision);
                if(cached!==undefined)return opts.shared?cached:structuredClone(cached);
            }
            const result=await request('get',{key}),raw=rawValue(result);
            if(!raw)return null;
            if(opts.type!=='json')return raw;
            const value=decoded(result);
            if(opts.shared)cache.set(key,result.info.revision,value,(typeof raw==='string'?Buffer.byteLength(raw):JSON.stringify(raw).length)*2);
            return value;
        });
    }
    async function readMany(keys,{shared=false}={}) {
        return runQueued('getMany',async request=>{
            const held=Object.fromEntries(keys.map(key=>[key,cache.peek(key)]));
            const revisions=Object.fromEntries(keys.filter(key=>held[key]).map(key=>[key,held[key].revision]));
            const results=await request('getMany',{keys,revisions});
            return Object.fromEntries(keys.map(key=>{
                // Same contract as get(key,{type:'json'}): absent or empty is null.
                const result=results[key];if(!result?.info||(!result.cached&&!rawValue(result)))return [key,null];
                let value;
                if(result.cached)value=held[key].value;
                else{
                    value=decoded(result);
                    if(value && typeof value==='object')cache.set(key,result.info.revision,value,
                        (typeof result.value==='string'?Buffer.byteLength(result.value):JSON.stringify(value).length)*2);
                }
                return [key,shared?value:structuredClone(value)];
            }));
        });
    }
    async function mutate(action,keys,updater,writeOptions={},readCurrent=true,prepareChanges) {
        return runQueued(action,async (request,phases)=>{
            let encoded;
            if (prepareChanges) {
                const started = performance.now();
                try {
                    encoded = await prepareChanges();
                } finally {
                    phases.encode = performance.now() - started;
                }
            }
            const transaction=await request('begin',{keys:readCurrent?keys:[],projections:writeOptions.readProjections});
            try{
                const current=readCurrent?Object.fromEntries(keys.map(key=>[key,decoded(transaction.values[key])])):{};
                const changes=encoded ? encoded.values : updater(current)||{};
                if(changes?.then){Promise.resolve(changes).catch(()=>{});throw TypeError('Database updater must be synchronous');}
                for(const key of Object.keys(changes))if(!keys.includes(key))throw Error(`Database updater wrote undeclared key: ${key}`);
                for(const key of Object.keys(changes))if(writeOptions.readProjections?.[key])throw Error(`Cannot replace projected collection: ${key}`);
                const result=await request('commit',{
                    token:transaction.token,changes,options:writeOptions,transferJsonKeys:encoded?.keys
                },encoded?.transfer);
                for(const key of result.changed)cache.invalidate(key);
                statistics={...statistics,...await request('stats')};
                return result;
            }catch(error){await request('rollback',{token:transaction.token}).catch(()=>{});throw error;}
        },keys);
    }
    // Maintenance writes through a second connection (WAL: one writer, many
    // readers). While it runs, new writes wait here, before entering the FIFO
    // queue, so no save races that writer's lock/busy_timeout; reads keep
    // flowing through the queue against their WAL snapshot.
    let writeGate=null;
    const gated=operation=>(...args)=>{
        if(!writeGate)return operation(...args);
        return (async()=>{while(writeGate)await writeGate;return operation(...args);})();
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
    const api={
        get:read,
        getMany:readMany,
        put:gated((key,value,opts={})=>mutate('put',[key],()=>({[key]:value}),opts,false)),
        putMany:gated((changes,{transferJsonKeys,...opts}={})=>mutate('putMany',Object.keys(changes),()=>changes,opts,false,
            transferJsonKeys?.length ? ()=>prepareJsonTransfer(changes,transferJsonKeys) : undefined)),
        updateMany:gated((...args)=>mutate('updateMany',...args)),
        findArticles:(key,query={})=>runRequest('findArticles',{key,options:query}),
        getEntries:(key,ids)=>runRequest('getEntries',{key,ids}),
        getChildEntries:(key,ids,selection={})=>runRequest('getChildEntries',{key,ids,selection}),
        getCacheLedgerPending:()=>runRequest('getCacheLedgerPending'),
        getExpiredCacheDismissals:now=>runRequest('getExpiredCacheDismissals',{now}),
        patchChildEntries:gated((key,patches,{fields={},writes={},...options}={})=>runQueued('patchChildEntries',async request=>{
            const result=await request('patchChildEntries',{key,patches,fields,writes,options});
            for(const changed of result.changed)cache.invalidate(changed);
            return result;
        },[key,...Object.keys(writes)])),
        patchEntries:gated((key,values,remove=[])=>runQueued('patchEntries',async request=>{
            const result=await request('patchEntries',{key,values,remove});
            if(result.changed)cache.invalidate(key);
            return result;
        })),
        repairGoogleNewsUrls:gated(destinations=>runQueued('repairGoogleNewsUrls',async request=>{
            const result=await request('repairGoogleNewsUrls',{destinations});
            for(const key of result.changed)cache.invalidate(key);
            return result;
        })),
        keys:()=>runRequest('keys'),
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
        cacheGet:path=>runRequest('cacheGet',{path}),
        cacheInfo:path=>runRequest('cacheInfo',{path}),
        cacheList:prefix=>runRequest('cacheList',{prefix}),
        cachePut:gated((path,json)=>runRequest('cachePut',{path,json})),
        cacheRemove:gated(path=>runRequest('cacheRemove',{path})),
        async close(){if(closed)return;closing=true;maintenanceAbort.abort(Error('SQLite storage closing'));await Promise.allSettled([...maintenanceTasks]);
            // Writes released by an aborted maintenance enqueue before close.
            while(writeGate)await writeGate;
            try{if(ready&&!failure)await runRequest('close');}finally{closed=true;cache.clear();if(worker)await worker.terminate();}},
    };
    return {api,initialize:start,onFatal:handler=>{onFatal=handler;},releaseParsedCache:()=>cache.clear(),
        resourceState:()=>({...cache.state(),...statistics,persistentValues:{entries:statistics.collections||0,bufferedEntries:0,utf8Bytes:0,unbufferedStringChars:0},transactions:queue.state()})};
}
