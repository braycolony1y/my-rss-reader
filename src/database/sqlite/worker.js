import { checkpointSqlite } from './checkpoints.js';
import { parentPort, workerData } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { ensureSqlite } from './migration.js';
import { createRepository, measureCollection } from './repository.js';
import { backupDatabase, maintainDatabase } from './maintenance.js';
import { createCacheFiles } from './cache-files.js';

let db,repository,transaction,timer,cacheFiles,checkpointTimer,optimizeTimer;
let lastActivity=Date.now();
const rollback=()=>{if(db?.isTransaction)db.exec('ROLLBACK');transaction=null;clearTimeout(timer);};
const descriptor=key=>repository.info(key)||null;
function readSnapshot(operation){
    const own=!db.isTransaction;if(own)db.exec('BEGIN');
    try{
        const result=operation();if(own)db.exec('COMMIT');return result;
    }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
}
function get(key,revision,keyTimings){
    return readSnapshot(()=>measureCollection(keyTimings,key,timing=>{
        const info=descriptor(key);
        if(revision!=null&&info?.revision!==revision){const error=Error('Ranking input changed before materialization');error.code='SQLITE_SNAPSHOT_CHANGED';throw error;}
        return {info,value:repository.read(key,timing)};
    }));
}
function measurePhase(phases, name, operation) {
    const started = performance.now();
    try {
        return operation();
    } finally {
        phases[name] = performance.now() - started;
    }
}
async function dispatch(action,args,{ phases, keys }) {
    if(transaction && !['commit','rollback'].includes(action))throw Error('SQLite transaction in progress');
    lastActivity=Date.now();
    if(action==='info')return measureCollection(keys,args.key,()=>descriptor(args.key));
    if(action==='getMany')return measurePhase(phases,'read',()=>readSnapshot(()=>Object.fromEntries(args.keys.map(key=>[
        key, measureCollection(keys,key,timing=>{
            const info=descriptor(key);
            if(info&&args.revisions?.[key]===info.revision)return {info,cached:true};
            return {info,value:info?repository.read(key,timing):null};
        })
    ]))));
    if(action==='get')return measurePhase(phases,'read',()=>get(args.key,args.revision,keys));
    if(action==='begin'){
        measurePhase(phases,'begin',()=>db.exec('BEGIN IMMEDIATE'));transaction=randomUUID();
        timer=setTimeout(()=>rollback(),30000);timer.unref();
        try {
            const values = args.keys.length ? measurePhase(phases,'read',()=>Object.fromEntries(args.keys.map(key=>{
                const result = args.projections?.[key] === 'links'
                    ? measureCollection(keys,key,timing=>{
                        const info=descriptor(key), value=repository.linkProjection(key);
                        timing.rows = value?.length ?? 0;
                        return {info,value};
                    })
                    : get(key,undefined,keys);
                return [key,result];
            }))) : {};
            return {token:transaction,values};
        } catch(error){measurePhase(phases,'rollback',rollback);throw error;}
    }
    if(action==='rollback'){if(args.token===transaction)rollback();return;}
    if(action==='commit'){
        if(args.token!==transaction)throw Error('Expired SQLite transaction token');
        try{
            const changed = measurePhase(phases,'commit',()=>{
                const changed = [];
                for (const [key,encoded] of Object.entries(args.changes)) {
                    const value = args.transferJsonKeys?.includes(key)
                        ? Buffer.concat(encoded).toString('utf8')
                        : encoded;
                    if (repository.write(key,value,args.options,keys)) changed.push(key);
                }
                return changed;
            });
            measurePhase(phases,'commitSql',()=>db.exec('COMMIT'));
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
        const { key, patches, fields, writes, options } = args;
        if (Object.keys(writes).some(name=>name===key || name.startsWith(`$${key}.`)))
            throw Error('Related writes cannot replace the patched parent or its children');
        measurePhase(phases,'begin',()=>db.exec('BEGIN IMMEDIATE'));
        try {
            const changed = measurePhase(phases,'commit',()=>{
                const updated = repository.patchChildEntries(key,patches,fields,keys);
                for (const [name,value] of Object.entries(writes)) {
                    if (repository.write(name,value,options,keys)) updated.push(name);
                }
                return updated;
            });
            measurePhase(phases,'commitSql',()=>db.exec('COMMIT'));
            return {changed};
        } catch(error){measurePhase(phases,'rollback',rollback);throw error;}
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
            const result = measurePhase(phases,'repairGoogleNewsUrls',()=>repository.repairGoogleNewsUrls(args.destinations,keys));
            measurePhase(phases,'commitSql',()=>db.exec('COMMIT'));
            return result;
        } catch(error){measurePhase(phases,'rollback',()=>db.exec('ROLLBACK'));throw error;}
    }
    if(action==='keys')return repository.keys();
    if(action==='cacheGet')return readSnapshot(()=>cacheFiles.get(args.path));
    if(action==='cacheInfo')return cacheFiles.info(args.path);
    if(action==='cacheList')return cacheFiles.list(args.prefix);
    if(action==='cachePut')return cacheFiles.put(args.path,args.json);
    if(action==='cacheRemove')return cacheFiles.remove(args.path);
    if(action==='stats')return {storage:'sqlite',...repository.stats(),collections:db.prepare('SELECT count(*) n FROM collections').get().n};
    if(action==='backup')return backupDatabase(db,workerData.root,args);
    if(action==='maintenance')return maintainDatabase(db);
    if(action==='close'){clearInterval(checkpointTimer);clearInterval(optimizeTimer);rollback();db.exec('PRAGMA optimize');checkpointSqlite(db,{idle:true});db.close();return;}
    throw Error('Unknown SQLite action');
}

try{
    db=await ensureSqlite(workerData);repository=createRepository(db);cacheFiles=createCacheFiles(db);
    // Startup never advertises readiness until a verified restorable backup exists.
    if(workerData.backupOnOpen)await backupDatabase(db,workerData.root);
    checkpointTimer=setInterval(()=>{try{checkpointSqlite(db,{idle:Date.now()-lastActivity>=30000});}catch(error){console.warn('[SQLITE CHECKPOINT]',error.message);}},30000);
    optimizeTimer=setInterval(()=>{if(!db.isTransaction)try{db.exec('PRAGMA optimize');}catch(error){console.warn('[SQLITE OPTIMIZE]',error.message);}},30*60000);
    checkpointTimer.unref();optimizeTimer.unref();
    parentPort.postMessage({ready:true});
    let queue=Promise.resolve();
    parentPort.on('message',message=>{
        queue=queue.then(async()=>{
            const timing = { workerMs: undefined, phases: {}, keys: [] };
            const started = performance.now();
            const finishTiming = () => {
                timing.workerMs = performance.now() - started;
                if (!Object.keys(timing.phases).length) timing.phases[message.action] = timing.workerMs;
                return timing;
            };
            try {
                const result = await dispatch(message.action,message.args||{},timing);
                parentPort.postMessage({id:message.id,result,timing:finishTiming()});
                if (message.action==='close') parentPort.close();
            } catch(error) {
                parentPort.postMessage({id:message.id,error:{message:error.message,code:error.code,stack:error.stack},
                    timing:timing.workerMs === undefined ? finishTiming() : timing});
            }
        });
    });
    parentPort.on('close',()=>{clearInterval(checkpointTimer);clearInterval(optimizeTimer);try{rollback();db.close();}catch{}});
}catch(error){parentPort.postMessage({fatal:{message:error.message,code:error.code,stack:error.stack}});parentPort.close();}
