import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteDatabaseStore } from '../src/database/sqlite/store.js';
import { fileHash } from '../src/database/sqlite/files.js';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { exportLegacyDatabase } from '../src/database/sqlite/export.js';
import { openSqlite } from '../src/database/sqlite/connection.js';
import { createCacheFilesystem, writeCacheJson } from '../src/database/cache-filesystem.js';
import { rollbackToJson } from '../src/database/sqlite/rollback.js';
import { createArticleTracer, createTraceWriter, observeArticleWork } from '../src/diagnostics/article-trace.js';

async function fixture(t,snapshot={feeds:'[]',articles:'[]'}){
    const root=await fs.mkdtemp('/tmp/rss-sqlite-test-');
    await fs.writeFile(path.join(root,'database.json'),JSON.stringify(snapshot));
    const owners=[];
    const open=()=>{const owner=createSqliteDatabaseStore({root});owners.push(owner);return owner.env.RSS_DATA;};
    t.after(async()=>{for(const owner of owners)await owner.close();await fs.rm(root,{recursive:true,force:true});});
    return {root,open};
}

test('lossless migration, normalized membership, indexed lookup and untouched original JSON',async t=>{
    const rows=[{link:'https://x.test/a',relatedArticles:[{link:'https://x.test/b',id:9}],title:'Điện thoại 📚',id:7},
        {link:'https://x.test/a',id:8,title:'Different variant'},{title:'No URL',odd:{nested:[1,null]}}];
    const initial={feeds:'[{"url":"https://x.test/rss","title":"Feed"}]',articles:JSON.stringify(rows),
        readStates:'["https://x.test/a"]',boardStates:'["https://x.test/a"]',userPreferences:'{"theme":"glass"}',
        smartCandidateSignature:'opaque',smartProgressivePublication:'null',smartSourceScores:{one:2},nativeFlag:false};
    const {root,open}=await fixture(t,initial),before=await fileHash(path.join(root,'database.json')),db=open();
    for(const [key,value]of Object.entries(initial))assert.deepEqual(await db.get(key),value||null,key);
    assert.deepEqual(await db.findArticles('articles',{links:['https://x.test/a']}),rows.slice(0,2));
    assert.deepEqual(await db.get('articles',{type:'json'}),rows);
    const shared=await db.get('articles',{type:'json',shared:true});
    const mutable=await db.get('articles',{type:'json'});mutable[0].title='changed only locally';
    assert.equal(shared[0].title,rows[0].title);
    await db.put('articles',JSON.stringify(rows));
    assert.equal(await db.get('articles',{type:'json',shared:true}),shared);
    await db.put('userPreferences','{"theme":"classic","new":true}');
    assert.equal(await fileHash(path.join(root,'database.json')),before);
    const sqlite=new DatabaseSync(path.join(root,'database_state/reader.sqlite'),{readOnly:true});
    assert.equal(sqlite.prepare('SELECT count(*) n FROM cluster_members').get().n,1);
    assert.equal(sqlite.prepare('PRAGMA journal_mode').get().journal_mode,'wal');sqlite.close();
    assert.equal((await open().get('userPreferences',{type:'json'})).theme,'classic');
});

test('atomic updates serialize across connections and roll back all keys on errors',async t=>{
    const {open}=await fixture(t,{feeds:'[]',articles:'[]',counter:'0',savedStates:'[]'}),left=open();
    await left.get('counter');const right=open();await right.get('counter');
    await Promise.all(Array.from({length:24},(_,i)=>(i%2?left:right).updateMany(['counter'],current=>({counter:JSON.stringify(current.counter+1)}))));
    assert.equal(await left.get('counter',{type:'json'}),24);
    await assert.rejects(left.updateMany(['counter'],async()=>({counter:'0'})),/synchronous/);
    await assert.rejects(left.updateMany(['counter'],()=>({other:'0'})),/undeclared/);
    await assert.rejects(left.putMany({counter:'0',articles:'not json'}),/valid array/);
    assert.equal(await right.get('counter',{type:'json'}),24);
    await assert.rejects(left.updateMany(['counter'],()=>{throw Error('callback failed');}),/callback failed/);
    assert.equal(await left.get('counter',{type:'json'}),24);
});

test('child-row patches preserve unselected entries, parent revisions and atomic related writes', async t => {
    const key = 'cacheIdentityLedger';
    const ids = Array.from({ length: 1002 }, (_, i) => `id-${i}`);
    const articles = Object.fromEntries(ids.map(id => [id, { auto_added: false }]));
    const pending = { link: 'https://example.test/pending' };
    articles[ids[0]].pending = pending;
    const dismissals = { expired: { expires_at: 2 }, active: { expires_at: 5 } };
    const { root, open } = await fixture(t, { feeds: '[]', articles: '[]',
        [key]: JSON.stringify({ initialized_at: 1, articles, dismissals }) });
    const first = open();
    await first.get('feeds');
    await first.close();
    const sqlite = new DatabaseSync(path.join(root, 'database_state/reader.sqlite'));
    sqlite.exec('DROP INDEX cache_ledger_pending; DROP INDEX cache_ledger_dismissal_expiry;');
    sqlite.close();

    const db = open();
    const selection = { fields: ['initialized_at'], children: ['articles', 'dismissals'] };
    assert.deepEqual(await db.getChildEntries(key, [...ids, 'expired', 'missing'], selection),
        { fields: { initialized_at: 1 }, children: { articles, dismissals: { expired: dismissals.expired } } });
    assert.deepEqual(await db.getCacheLedgerPending(), [pending]);
    assert.deepEqual(await db.getExpiredCacheDismissals(2), ['expired']);
    const before = await db.get(key, { fingerprint: true });
    await db.patchChildEntries(key, {
        articles: { upsert: { [ids[0]]: { auto_added: true }, new: { auto_added: false, pending } }, remove: ids.slice(1, -1) },
        dismissals: { upsert: { created: { expires_at: 20 } }, remove: ['expired'] }
    }, { writes: { boardStates: '["added"]' } });
    assert.notEqual((await db.get(key, { fingerprint: true })).digest, before.digest);
    await assert.rejects(before.readAsync(), { code: 'SQLITE_SNAPSHOT_CHANGED' });
    const kept = { [ids[0]]: { auto_added: true }, [ids.at(-1)]: { auto_added: false }, new: { auto_added: false, pending } };
    assert.deepEqual(await db.getChildEntries(key, [...ids, 'expired', 'active', 'created', 'new'], selection), {
        fields: { initialized_at: 1 }, children: { articles: kept, dismissals: { active: dismissals.active, created: { expires_at: 20 } } }
    });

    await assert.rejects(db.patchChildEntries(key, { articles: { remove: ['new'] } },
        { fields: { initialized_at: 2 }, writes: { boardStates: '["uncommitted"]', feeds: 'invalid' } }), /valid array/);
    assert.deepEqual(await db.getCacheLedgerPending(), [pending]);
    assert.deepEqual(await db.get('boardStates', { type: 'json' }), ['added']);
    assert.deepEqual(await db.getChildEntries(key, [], { fields: ['initialized_at'] }), { fields: { initialized_at: 1 }, children: {} });
    const beforeNoop = await db.get(key, { fingerprint: true });
    await db.patchChildEntries(key, { articles: { upsert: { new: kept.new }, remove: ['missing'] } }, { fields: { initialized_at: 1 } });
    assert.equal((await db.get(key, { fingerprint: true })).digest, beforeNoop.digest);
    await db.patchChildEntries(key, {}, { fields: { initialized_at: 3 } });
    assert.deepEqual(await db.getChildEntries(key, ['new'], selection), {
        fields: { initialized_at: 3 }, children: { articles: { new: kept.new }, dismissals: {} }
    });
    const check = new DatabaseSync(path.join(root, 'database_state/reader.sqlite'), { readOnly: true });
    try {
        const result = check.prepare('SELECT item_count FROM collections WHERE name=?').get('$cacheIdentityLedger.articles');
        assert.equal(result.item_count, 3);
    } finally { check.close(); }
});

test('SQLite records a contended read in the waiting article trace and limits warnings', async t => {
    const { root, open } = await fixture(t);
    let clock = 0;
    t.mock.method(performance, 'now', () => clock);
    const warn = t.mock.method(console, 'warn', () => {});
    const db = open();
    await db.get('feeds');
    const filename = path.join(root, 'diagnostics', 'article-traces.jsonl');
    const writer = createTraceWriter(filename);
    const tracer = createArticleTracer(root, { writer, log() {} });
    const holder = tracer.start('https://example.test/holder', { lane: 'p0' });
    const reader = tracer.start('https://example.test/reader', { lane: 'p0' });
    const cachePath = 'article_cache/private-key.json';

    await reader.run(() => db.cacheInfo(cachePath));
    let read;
    await holder.run(() => db.updateMany(['feeds'], () => {
        clock += 10_200;
        read = reader.run(() => observeArticleWork('snapshot.check', {}, () => db.cacheInfo(cachePath)));
        clock += 10_400;
        return {};
    }));
    assert.equal(await read, null);
    reader.finish({ outcome: 'ok' });
    holder.finish({ outcome: 'ok' });
    assert.equal(warn.mock.calls.length, 1);
    assert.match(warn.mock.calls[0].arguments[0],
        /^\[DB QUEUE SLOW\] action=updateMany waitMs=0 runMs=20600 depth=0 holder=- holderElapsedMs=- workerMs=\d+ mainMs=\d+ postMs=0 phases=begin=\d+,read=\d+,commit=\d+,commitSql=\d+,stats=\d+ keys=feeds:\d+ms\/0r\/0c\/0d\/0s\/2b$/);

    clock += 10_000;
    const outsideTrace = db.cacheInfo(cachePath);
    clock += 1000;
    assert.equal(await outsideTrace, null);
    assert.match(warn.mock.calls[1].arguments[0],
        /^\[DB QUEUE SLOW\] action=cacheInfo waitMs=1000 runMs=0 depth=0 holder=- holderElapsedMs=- workerMs=\d+ mainMs=0 postMs=0 phases=cacheInfo=\d+ keys=-$/);

    await writer.flush();
    const jsonl = await fs.readFile(filename, 'utf8');
    assert.doesNotMatch(jsonl, /private-key/);
    const [readerRecord, holderRecord] = jsonl.trim().split('\n').map(JSON.parse);
    assert.equal(readerRecord.id, reader.id);
    assert.deepEqual(readerRecord.events.filter(event => event.name === 'db.queue'), [{
        name: 'db.queue', atMs: 20_600, action: 'cacheInfo', waitMs: 10_400, runMs: 0,
        depthAtEnqueue: 1, holderAction: 'updateMany', holderElapsedMs: 10_200, holderKey: 'feeds'
    }]);
    assert.equal(readerRecord.events.find(event => event.name === 'snapshot.check').durationMs, 10_400);
    assert.equal(holderRecord.id, holder.id);
    assert.equal(holderRecord.events.some(event => event.name === 'db.queue'), false);
});

test('SQLite slow execution warnings report the three longest collections even within the wait warning interval', async t => {
    const { open } = await fixture(t);
    const db = open();
    await db.get('feeds');
    let clock = 0;
    t.mock.method(performance, 'now', () => clock);
    const postMessage = Worker.prototype.postMessage;
    t.mock.method(Worker.prototype, 'postMessage', function (...args) {
        clock += 2;
        return postMessage.apply(this, args);
    });
    const warn = t.mock.method(console, 'warn', () => {});
    const changes = { first: ['one'], second: ['two'], third: ['three'], fourth: ['four'] };

    for (let i = 0; i < 2; i++) {
        await db.updateMany(Object.keys(changes), () => {
            clock += 2000;
            return changes;
        });
    }

    assert.equal(warn.mock.calls.length, 2);
    for (const [i, call] of warn.mock.calls.entries()) {
        const line = call.arguments[0];
        const [, workerMs, mainMs, keys] = line.match(
            /runMs=2006 .* workerMs=(\d+) mainMs=(\d+) postMs=6 phases=begin=\d+,read=\d+,commit=\d+,commitSql=\d+,stats=\d+ keys=(\S+)$/);
        assert.ok(Math.abs(Number(workerMs) + Number(mainMs) - 2006) <= 1);
        const entries = keys.split(';');
        assert.equal(entries.length, 3);
        assert.equal(new Set(entries.map(entry => entry.split(':')[0])).size, 3);
        const times = entries.map(entry => {
            const [, key, ms, rows, changed, bytes] = entry.match(/^(\w+):(\d+)ms\/(\d+)r\/(\d+)c\/0d\/0s\/(\d+)b$/);
            assert.ok(Object.hasOwn(changes, key));
            const rowBytes = JSON.stringify(changes[key][0]).length;
            assert.equal(Number(bytes), i === 0 ? rowBytes : rowBytes + JSON.stringify(changes[key]).length);
            assert.equal(Number(rows), i === 0 ? 1 : 2);
            assert.equal(Number(changed), i === 0 ? 1 : 0);
            return Number(ms);
        });
        assert.deepEqual(times, times.toSorted((a, b) => b - a));
    }
});

test('SQLite worker reports transaction phases and collection work alongside normal results and errors', async t => {
    const unchanged = { link: 'https://example.test/stay' };
    const old = {
        link: 'https://example.test/update', feedUrl: 'https://example.test/feed',
        relatedArticles: [{ link: 'https://example.test/member' }], topStory: { feed: 'top' }
    };
    const removed = { link: 'https://example.test/remove' };
    const initial = JSON.stringify([unchanged, old, removed]);
    const next = [{ ...old, title: 'updated' }, unchanged,
        { link: 'https://example.test/new', feedUrl: 'https://example.test/new-feed' }];
    const { root } = await fixture(t, { feeds: '[]', articles: initial });
    const worker = new Worker(new URL('../src/database/sqlite/worker.js', import.meta.url), {
        workerData: { root, filename: path.join(root, 'database_state', 'reader.sqlite') }
    });
    t.after(() => worker.terminate());
    assert.deepEqual((await once(worker, 'message'))[0], { ready: true });
    let id = 0;
    async function request(action, args) {
        const response = once(worker, 'message');
        worker.postMessage({ id: ++id, action, args });
        const [message] = await response;
        assert.equal(message.id, id);
        return message;
    }
    function assertPhases(timing, names) {
        assert.deepEqual(Object.keys(timing.phases), names);
        const durations = Object.values(timing.phases);
        assert.ok(durations.every(ms => Number.isFinite(ms) && ms >= 0));
        assert.ok(durations.reduce((a, b) => a + b, 0) <= timing.workerMs);
    }
    function assertKey({ ms, ...counts }, expected, phaseMs) {
        assert.ok(ms >= 0 && ms <= phaseMs);
        assert.deepEqual(counts, expected);
    }

    const begin = await request('begin', { keys: ['articles'] });
    assert.equal(begin.result.values.articles.value, initial);
    assertPhases(begin.timing, ['begin', 'read']);
    assert.equal(begin.timing.keys.length, 1);
    assertKey(begin.timing.keys[0],
        { key: 'articles', rows: 3, changed: 0, deleted: 0, sideWrites: 0, bytes: initial.length }, begin.timing.phases.read);

    const commit = await request('commit', { token: begin.result.token, changes: {
        articles: JSON.stringify(next), topStoriesPublished: { articles: [unchanged] }
    } });
    assert.deepEqual(commit.result, { changed: ['articles', 'topStoriesPublished'] });
    assertPhases(commit.timing, ['commit', 'commitSql']);
    const [articles, published, child] = commit.timing.keys;
    assert.equal(commit.timing.keys.length, 3);
    assertKey(articles, { key: 'articles', rows: 3, changed: 2, deleted: 1, sideWrites: 5,
        bytes: next.reduce((sum, row) => sum + JSON.stringify(row).length, 0) }, commit.timing.phases.commit);
    assert.equal(published.key, 'topStoriesPublished');
    assertKey(child, { key: '$topStoriesPublished.articles', rows: 1, changed: 1, deleted: 0, sideWrites: 0,
        bytes: JSON.stringify(unchanged).length }, commit.timing.phases.commit);
    assert.ok(articles.ms + published.ms + child.ms <= commit.timing.phases.commit);

    const stats = await request('stats');
    assertPhases(stats.timing, ['stats']);
    assert.equal(stats.result.storage, 'sqlite');

    const get = await request('get', { key: 'articles' });
    assert.equal(get.result.value, JSON.stringify(next));
    assertPhases(get.timing, ['read']);
    assertKey(get.timing.keys[0], { key: 'articles', rows: 3, changed: 0, deleted: 0, sideWrites: 0,
        bytes: get.result.value.length }, get.timing.phases.read);

    const many = await request('getMany', {
        keys: ['articles', 'missing', 'feeds'], revisions: { articles: get.result.info.revision }
    });
    assertPhases(many.timing, ['read']);
    assert.equal(many.result.articles.cached, true);
    assert.equal(many.result.missing.value, null);
    assert.equal(many.result.feeds.value, '[]');
    assert.deepEqual(many.timing.keys.map(({ key, bytes }) => [key, bytes]), [
        ['articles', 0], ['missing', 0], ['feeds', 2]
    ]);

    const failedBegin = await request('begin', { keys: [] });
    assertPhases(failedBegin.timing, ['begin']);
    const failed = await request('commit', { token: failedBegin.result.token, changes: { articles: 'invalid' } });
    assert.match(failed.error.message, /valid array/);
    assertPhases(failed.timing, ['commit', 'rollback']);
    assert.equal(failed.timing.keys[0].key, 'articles');

    const ledgerKey = 'cacheIdentityLedger';
    const delta = await request('patchChildEntries', { key: ledgerKey, patches: { articles: { upsert: { one: old, two: unchanged } } },
        fields: { initialized_at: 1 }, writes: {} });
    assertPhases(delta.timing, ['begin', 'commit', 'commitSql']);
    const childDelta = delta.timing.keys.find(entry => entry.key === '$cacheIdentityLedger.articles');
    assertKey(childDelta, { key: '$cacheIdentityLedger.articles', rows: 2, changed: 2, deleted: 0, sideWrites: 0,
        bytes: JSON.stringify(old).length + JSON.stringify(unchanged).length }, delta.timing.phases.commit);
    const childGet = await request('getChildEntries', { key: ledgerKey, ids: ['two'], selection: { children: ['articles'] } });
    assert.deepEqual(childGet.result, { fields: {}, children: { articles: { two: unchanged } } });
    assertPhases(childGet.timing, ['read']);
    assertKey(childGet.timing.keys[1], { key: '$cacheIdentityLedger.articles', rows: 1, changed: 0, deleted: 0, sideWrites: 0,
        bytes: JSON.stringify(unchanged).length }, childGet.timing.phases.read);
    await request('close');
});

test('rank fingerprints are cheap, revision pinned and detect changes before materialization',async t=>{
    const {open}=await fixture(t,{feeds:'[]',articles:'[]',smartClusters:'[{"link":"a"}]',smartRawArticles:'[]'}),db=open();
    const clusters=await db.get('smartClusters',{fingerprint:true}),raw=await db.get('smartRawArticles',{fingerprint:true});
    assert.equal(await clusters.readAsync(),'[{"link":"a"}]');
    assert.equal(await raw.readAsync(),'[]');
    await db.put('smartClusters','[{"link":"b"}]');
    await assert.rejects(clusters.readAsync(),{code:'SQLITE_SNAPSHOT_CHANGED'});
    assert.notEqual((await db.get('smartClusters',{fingerprint:true})).digest,clusters.digest);
});

test('overlay replay, split Smart data, backups and restoration preserve the final state',async t=>{
    const {root,open}=await fixture(t,{feeds:'[]',articles:'[]',readStates:'["old"]',__stateRevision:3});
    await fs.writeFile(path.join(root,'smart-data.json'),JSON.stringify({smartClusters:'[{"link":"smart"}]',__smartStateRevision:2}));
    await fs.mkdir(path.join(root,'database_state/database-state.json'),{recursive:true});
    await fs.writeFile(path.join(root,'database_state/database-state.json/5.readStates.json'),JSON.stringify({value:'["new"]'}));
    await fs.writeFile(path.join(root,'database-state.json'),JSON.stringify({format:'rss-keyed-overlay-v1',revision:5,files:{readStates:'5.readStates.json'}}));
    await fs.writeFile(path.join(root,'smart-state.json'),JSON.stringify({revision:4,values:{smartClusterVersion:'new-version'}}));
    const db=open();assert.deepEqual(await db.get('readStates',{type:'json'}),['new']);
    assert.equal(await db.get('smartClusterVersion'),'new-version');
    await db.put('savedStates','["after-cutover"]');
    const backup=await db.backup({});
    const restoredRoot=await fs.mkdtemp('/tmp/rss-sqlite-restore-');
    t.after(()=>fs.rm(restoredRoot,{recursive:true,force:true}));
    await fs.mkdir(path.join(restoredRoot,'database_state'));
    await fs.copyFile(backup.filename,path.join(restoredRoot,'database_state/reader.sqlite'));
    const restored=createSqliteDatabaseStore({root:restoredRoot});t.after(()=>restored.close());
    assert.deepEqual(await restored.env.RSS_DATA.get('savedStates',{type:'json'}),['after-cutover']);
    assert.deepEqual(await restored.env.RSS_DATA.get('readStates',{type:'json'}),['new']);
    assert.equal((await restored.env.RSS_DATA.get('smartClusters',{type:'json'}))[0].link,'smart');
    const report=await db.maintenance();assert.equal(report.integrity,'ok');
});

test('normalized published rankings preserve envelopes and incremental record updates',async t=>{
    const {root,open}=await fixture(t),db=open();
    const publication={version:2,articles:[{link:'https://a.test',clusterId:'c1',topStory:{feed:'news_vietnam',rank:1,isTop:true},ranking:{score:42}}],trailer:{unknown:true}};
    await db.put('topStoriesPublished',JSON.stringify(publication));
    assert.deepEqual(await db.get('topStoriesPublished',{type:'json'}),publication);
    const sqlite=new DatabaseSync(path.join(root,'database_state/reader.sqlite'),{readOnly:true});
    assert.equal(sqlite.prepare('SELECT count(*) n FROM rankings').get().n,1);
    assert.equal(sqlite.prepare("SELECT count(*) n FROM articles WHERE collection='$topStoriesPublished.articles'").get().n,1);sqlite.close();
    const before=await db.get('topStoriesPublished',{fingerprint:true});publication.articles[0].ranking.score=43;
    await db.put('topStoriesPublished',JSON.stringify(publication));
    assert.notEqual((await db.get('topStoriesPublished',{fingerprint:true})).digest,before.digest);
    assert.deepEqual(await db.get('topStoriesPublished',{type:'json'}),publication);
});

test('entry updates preserve unrelated cache rows and invalidate shared reads across connections',async t=>{
    const {open}=await fixture(t,{feeds:'[]',articles:'[]',cache:'{"a":{"n":1},"b":2}'}),db=open();
    await db.get('cache',{type:'json',shared:true});const other=open();await other.get('feeds');
    await other.patchEntries('cache',{a:{n:3},c:4},['b']);
    assert.deepEqual(await db.getEntries('cache',['a','b','c']),{a:{n:3},c:4});
    assert.deepEqual(await db.get('cache',{type:'json',shared:true}),{a:{n:3},c:4});
    await assert.rejects(db.updateMany(['articles'],()=>({articles:'[]'}),{readProjections:{articles:'links'}}),/projected/);
});

test('migration preserves opaque JSON-like strings, native Unicode and surrogate boundaries',async t=>{
    const native={text:'prefix\ud800suffix',key:'Giữ 📚'},raw='prefix\ud800suffix';
    const {open}=await fixture(t,{feeds:'[]',articles:'[]',native,raw,opaque:'{not JSON',arrayLike:'[not JSON'}),db=open();
    assert.equal(await db.get('raw'),raw);assert.deepEqual(await db.get('native'),native);
    assert.equal(await db.get('opaque'),'{not JSON');assert.equal(await db.get('arrayLike'),'[not JSON');
});

test('WAL recovers committed changes and discards interrupted transactions; rollback export restores latest values',async t=>{
    const {root,open}=await fixture(t,{feeds:'[]',articles:'[]',counter:'1'}),db=open();await db.get('counter');
    for(const action of ['commit','uncommitted']){
        const child=spawn(process.execPath,[fileURLToPath(new URL('./helpers/sqlite-crash.js',import.meta.url)),path.join(root,'database_state/reader.sqlite'),action],{stdio:['ignore','pipe','pipe']});
        let stderr='';child.stderr.on('data',chunk=>stderr+=chunk);
        await Promise.race([once(child.stdout,'data'),once(child,'exit').then(()=>{throw Error(stderr||'crash helper exited early');})]);
        const exit=once(child,'exit');child.kill('SIGKILL');await exit;
        assert.equal(await db.get('counter'),action==='commit'?'999':'44');
        if(action==='commit')await db.put('counter','44');
        else assert.equal(await db.get('counter'),'44');
    }
    const directory=path.join(root,'export'),sqlite=openSqlite(path.join(root,'database_state/reader.sqlite'),{readOnly:true});
    try{await exportLegacyDatabase(sqlite,directory);}finally{sqlite.close();}
    const restored=createSqliteDatabaseStore({root:directory});t.after(()=>restored.close());
    assert.equal(await restored.env.RSS_DATA.get('counter'),'44');
});

test('article and thread JSON caches move into SQLite while original files remain unchanged',async t=>{
    const {root,open}=await fixture(t);
    const directory=path.join(root,'article_cache');await fs.mkdir(path.join(directory,'threads'),{recursive:true});
    const file=path.join(directory,'sample.json'),original=JSON.stringify({version:62,cachedAt:123,url:'https://a.test',result:{content:'<p>Original</p>'}});
    await fs.writeFile(file,original);const db=open();await db.get('feeds');
    const virtual=createCacheFilesystem(db,{root});
    assert.equal(await virtual.readFile(file,'utf8'),original);
    const updated={version:62,cachedAt:456,url:'https://a.test',result:{content:'<p>Updated</p>'}};
    await writeCacheJson(db,file,updated,()=>{throw Error('Unexpected JSON file write');},{root});
    assert.equal(await fs.readFile(file,'utf8'),original);
    assert.deepEqual(JSON.parse(await virtual.readFile(file,'utf8')),updated);
    assert.equal((await db.cacheList('article_cache/'))[0].cached_at,456);
    await virtual.unlink(file);await assert.rejects(virtual.readFile(file,'utf8'),{code:'ENOENT'});
    assert.equal((await virtual.readdir(directory)).includes('sample.json'),false);
    assert.equal(await fs.readFile(file,'utf8'),original);
    const folder=path.join(directory,'pdf','b'.repeat(64));await fs.mkdir(folder,{recursive:true});
    await db.cachePut('article_cache/pdf/'+'b'.repeat(64)+'/job.json','{"id":"old","status":"ready"}');
    await virtual.rm(folder,{recursive:true,force:true});
    assert.equal(await db.cacheGet('article_cache/pdf/'+'b'.repeat(64)+'/job.json'),null);
});

test('Board archives update individual posts, preserve snapshots and support verified rollback',async t=>{
    const {root,open}=await fixture(t),db=open();await db.get('feeds');
    const relative='article_cache/threads/'+ 'a'.repeat(64)+'.json';
    const archive={thread_id:'thread:1',posts:{one:{post_id:'one',current_content:'Original'},two:{post_id:'two',current_content:'Keep'}},legacy_snapshots:[{content:'old',captured_at:'2026-01-01'}]};
    await db.cachePut(relative,JSON.stringify(archive));
    const sql=new DatabaseSync(path.join(root,'database_state/reader.sqlite'));
    sql.exec('CREATE TABLE test_post_updates(n INTEGER); INSERT INTO test_post_updates VALUES(0); CREATE TRIGGER test_changed_post AFTER UPDATE ON archive_entries BEGIN UPDATE test_post_updates SET n=n+1; END;');
    archive.posts.one.current_content='Updated';await db.cachePut(relative,JSON.stringify(archive));
    assert.equal(sql.prepare('SELECT n FROM test_post_updates').get().n,1);
    assert.equal(sql.prepare('SELECT count(*) n FROM archive_entries').get().n,3);
    assert.deepEqual(JSON.parse((await db.cacheGet(relative)).json),archive);sql.close();
    await db.put('savedStates','["latest"]');
    const ledgerKey = 'cacheIdentityLedger';
    await db.put(ledgerKey, JSON.stringify({ initialized_at: 100, articles: { 99: { auto_added: false } }, dismissals: {} }));
    await db.patchChildEntries(ledgerKey, { articles: { upsert: { 2: { auto_added: true } } }, dismissals: { upsert: { x: { expires_at: 500 } } } });
    const result=await rollbackToJson(root);assert.equal(result.verified,true);
    const exported = JSON.parse(await fs.readFile(path.join(root,'database.json'),'utf8'));
    assert.deepEqual(JSON.parse(exported.savedStates),['latest']);
    assert.deepEqual(JSON.parse(exported[ledgerKey]), {
        initialized_at: 100, articles: { 2: { auto_added: true }, 99: { auto_added: false } }, dismissals: { x: { expires_at: 500 } }
    });
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(root,relative),'utf8')),archive);
    assert.equal(JSON.parse(await fs.readFile(path.join(root,'database_state/backend.json'),'utf8')).backend,'json');
});
