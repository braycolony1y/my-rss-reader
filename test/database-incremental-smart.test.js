import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createDatabaseStore} from '../src/database/store.js';

test('Smart metadata and rank updates preserve corpus files and recover through a later full publication', async()=>{
    const directory=await fs.mkdtemp(path.join(os.tmpdir(),'rss-smart-incremental-')),previous=process.cwd();
    process.chdir(directory);
    let db, restarted;
    try {
        const article={title:'Original',link:'https://example.test/one'};
        await fs.writeFile('database.json',JSON.stringify({articles:JSON.stringify([article]),feeds:'[]',topStoriesState:'{"old":true}'}));
        await fs.writeFile('smart-data.json',JSON.stringify({smartClusters:JSON.stringify([article]),topStoriesPublished:'{"old":true}'}));
        db=createDatabaseStore().env.RSS_DATA;
        const mainBefore=await fs.readFile('database.json','utf8'),smartBefore=await fs.readFile('smart-data.json','utf8');
        await db.putMany({smartCandidateSignature:'new-signature',smartClusterState:'{"version":2}'});
        await db.put('topStoriesState','{"rank":2}');
        await db.put('topStoriesPublished','{"generation":2}');
        assert.equal(await fs.readFile('database.json','utf8'),mainBefore);
        assert.equal(await fs.readFile('smart-data.json','utf8'),smartBefore);
        restarted=createDatabaseStore().env.RSS_DATA;
        assert.equal(await restarted.get('topStoriesState'),' {"rank":2}'.trim());
        assert.equal(await restarted.get('smartCandidateSignature'),'new-signature');
        assert.equal(await restarted.get('topStoriesPublished'),'{"generation":2}');
        await restarted.close();
        restarted = undefined;
        await db.putMany({smartClusters:JSON.stringify([{...article,title:'Updated'}]),smartClusterVersion:'v3'});
        restarted=createDatabaseStore().env.RSS_DATA;
        assert.equal((await restarted.get('smartClusters',{type:'json'}))[0].title,'Updated');
        assert.equal(await restarted.get('topStoriesPublished'),'{"generation":2}');
        assert.equal(await restarted.get('smartClusterState'),'{"version":2}');
        assert.equal(await restarted.get('topStoriesState'),'{"rank":2}');
    } finally {
        await restarted?.close();
        await db?.close();
        process.chdir(previous);
        await fs.rm(directory,{recursive:true,force:true});
    }
});

test('SQLite preserves chunked snapshot text and rolls back all keys on an invalid snapshot', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rss-smart-transfer-'));
    const db = createDatabaseStore({ root }).env.RSS_DATA;
    try {
        const article = { link: 'https://example.test/utf8', title: 'Tiếng Việt', content: '' };
        const prefixLength = JSON.stringify([article]).length - 3;
        article.content = 'x'.repeat(256 * 1024 - prefixLength - 1) + '🪁 Cà Mau 漢字';
        const smartClusters = JSON.stringify([article]);
        const options = { transferJsonKeys: ['smartClusters'] };
        await db.putMany({ smartClusterVersion: 'old', smartClusters }, options);
        assert.deepEqual(await db.get('smartClusters', { type: 'json' }), [article]);
        await assert.rejects(db.putMany({ smartClusterVersion: 'new', smartClusters: '{' }, options), /not a valid array/);
        assert.equal(await db.get('smartClusterVersion'), 'old');
        assert.deepEqual(await db.get('smartClusters', { type: 'json' }), [article]);
    } finally {
        await db.close();
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('SQLite batches ordered snapshot reads and preserves native and JSON values', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rss-smart-read-batches-'));
    const db = createDatabaseStore({ root }).env.RSS_DATA;
    const json = { type: 'json', shared: true, chunked: true };
    try {
        const clusters = Array.from({ length: 150 }, (_, index) => ({
            link: `https://example.test/${index % 13}`,
            relatedArticles: index % 3 ? [] : [{ link: `https://example.test/member/${index}`, title: 'Trà Vinh 🪁' }],
            title: `Lead ${index}`
        }));
        await db.put('smartClusters', JSON.stringify(clusters));
        const first = await db.get('smartClusters', json);
        assert.equal(JSON.stringify(first), JSON.stringify(clusters));
        assert.equal(await db.get('smartClusters', json), first);
        const replacement = [...clusters].reverse();
        // Separate WAL lanes may read the preceding committed snapshot while
        // a publish is in flight. Await the commit when testing its new revision.
        await db.put('smartClusters', replacement);
        const next = await db.get('smartClusters', json);
        assert.equal(JSON.stringify(next), JSON.stringify(replacement));
        assert.notEqual(next, first);
        assert.deepEqual(await db.get('articles', json), []);
        assert.equal(await db.get('missing', json), null);

        const records = [...clusters, null, true, '\uD800', 'x\u0000y', 9007199254740992, { nested: ['𠮷'] }];
        const state = { filterVersion: 'fixture', records, fallback: false };
        const serialized = JSON.stringify(state);
        const surrogateBoundary = serialized.indexOf('🪁') + 1;
        await db.putJsonParts('smartTopPrefilterState', [serialized.slice(0, surrogateBoundary), serialized.slice(surrogateBoundary)]);
        assert.equal(await db.get('smartTopPrefilterState'), serialized);
        const batchedState = await db.get('smartTopPrefilterState', { type: 'json', chunked: 'records' });
        assert.equal(JSON.stringify(batchedState), serialized);
    } finally {
        await db.close();
        await fs.rm(root, { recursive: true, force: true });
    }
});
