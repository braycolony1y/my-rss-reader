import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createSqliteClient } from '../src/database/sqlite/client.js';
import { createStoriesRanking } from '../src/ranking/story-ranking-service.js';
import { readRankingFile, STORY_RANKING_FORMAT } from '../src/ranking/story-ranking-file.js';
import { storyFilterKey } from '../src/ranking/story-views.js';
import { beginSmartRefresh, endSmartRefresh } from '../src/smart/refresh/coordination.js';

const now = Date.UTC(2026, 11, 6, 12);
const report = (id, domain = 'example.test') => ({
    link: `https://${domain}/${id}`, title: 'Flood forces evacuation in ' + id, smartCategory: 'news_global',
    pubDate: new Date(now - 3600000).toISOString(), domain
});
const query = {
    destination: 'news_global', searchQuery: '', hiddenStates: [], blockedKeywords: [], readStates: [],
    unavailableUrls: [], latestVersion: 'v1', requestedPage: 1, limit: 1
};

async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), 'stories-ranking-test-'));
    const filename = join(root, 'database_state', 'reader.sqlite');
    await mkdir(join(root, 'database_state'));
    const client = createSqliteClient({ root, filename });
    const db = client.api;
    const instances = [];
    t.after(async () => {
        for (const instance of instances) await instance.close();
        await db.close();
        await rm(root, { force: true, recursive: true });
    });
    await client.initialize();
    const publish = version => db.putMany({
        smartClusterVersion: version,
        smartClusters: JSON.stringify([report('North'), report('South'), report('West')])
    });
    await publish('v1');
    const rankingFile = filename + '.stories-ranking';
    return {
        root, filename, rankingFile, db, publish,
        create(options = {}) {
            const instance = createStoriesRanking({ db, clock: () => now, background: false, ...options });
            instances.push(instance);
            return instance;
        }
    };
}

function mutateFile(path, sql, ...args) {
    const db = new DatabaseSync(path);
    try { db.prepare(sql).run(...args); }
    finally { db.close(); }
}

test('persisted tokens survive one publication and reset when their base is released', { timeout: 15000 }, async t => {
    const f = await fixture(t);
    const ranking = f.create();
    await ranking.start();
    const first = await ranking.page(query);
    assert.ok(first.smartViewToken);
    await f.publish('v2');
    await ranking.refresh();
    const next = { ...query, smartView: first.smartViewToken, requestedPage: 2, latestVersion: 'v2' };
    assert.equal((await ranking.page(next)).rankingVersion, 'v1');
    await f.publish('v3');
    await ranking.refresh();
    const reset = await ranking.page({ ...next, latestVersion: 'v3' });
    assert.equal(reset.rankingVersion, 'v3');
    assert.equal(reset.currentPage, 1);
    assert.equal(reset.viewReset, true);
    assert.equal(reset.articles.length, 1);
});

test('aged persisted rankings serve stale immediately and the minute check recomputes scores with the override', { timeout: 15000 }, async t => {
    const oldCap = process.env.SMART_RANKING_MAX_STALE_MS;
    process.env.SMART_RANKING_MAX_STALE_MS = '250';
    t.after(() => {
        if (oldCap === undefined) delete process.env.SMART_RANKING_MAX_STALE_MS;
        else process.env.SMART_RANKING_MAX_STALE_MS = oldCap;
    });
    const f = await fixture(t);
    const baseline = f.create();
    await baseline.start();
    const first = await baseline.page(query);
    await baseline.close();
    let clock = now + 250;
    let ready = Promise.withResolvers();
    const ranking = f.create({ clock: () => clock, background: true, refreshMs: 15, minIntervalMs: 0,
        onBuilt: result => ready.resolve(result) });
    await ranking.prepareReader();
    assert.equal((await ranking.page(query)).rankingStale, false, 'the age equal to the override is still fresh');
    assert.equal((await ranking.start()).reused, true);
    ready = Promise.withResolvers();
    clock += 24 * 3600000;
    assert.equal((await ranking.page(query)).rankingStale, true);
    await Promise.race([ready.promise, delay(5000, null, { ref: false }).then(() => assert.fail('age refresh never finished'))]);
    const fresh = await ranking.page(query);
    assert.equal(fresh.rankingStale, false);
    assert.equal(fresh.rankingComputedAt, clock);
    assert.notDeepEqual(fresh.articles[0].ranking, first.articles[0].ranking);
});

test('startup repairs corrupt, partial and empty metadata files and invalidates old formats', { timeout: 40000 }, async t => {
    const f = await fixture(t);
    const seed = f.create();
    await seed.start();
    await seed.close();
    const valid = await readFile(f.rankingFile);
    for (const kind of ['corrupt', 'partial', 'empty metadata', 'format mismatch']) {
        await t.test(kind, async () => {
            if (kind === 'corrupt') await writeFile(f.rankingFile, 'not a SQLite file');
            else if (kind === 'partial') await writeFile(f.rankingFile, valid.subarray(0, 16384));
            else {
                await writeFile(f.rankingFile, valid);
                if (kind === 'empty metadata') mutateFile(f.rankingFile, 'DELETE FROM metadata');
                else {
                    const previousFormat = JSON.parse(STORY_RANKING_FORMAT);
                    previousFormat[0]--;
                    mutateFile(f.rankingFile, 'UPDATE metadata SET value = json_set(value, ?, ?)', '$.format', JSON.stringify(previousFormat));
                }
            }
            const ranking = f.create({ hasHeadroom: () => true });
            await ranking.prepareReader();
            const pending = await ranking.page(query);
            assert.equal(pending.rankingVersion, null);
            assert.equal(pending.rankingStale, true);
            assert.equal((await ranking.start()).reused, undefined);
            assert.equal((await ranking.page(query)).articles.length, 1);
            await ranking.close();
        });
    }
});

test('a bad lazy view returns pending and rebuilds at the same source version; bad incremental sections fall back to a full build',
    { timeout: 15000 }, async t => {
        const f = await fixture(t);
        const seed = f.create();
        await seed.start();
        await seed.close();
        mutateFile(f.rankingFile, 'UPDATE ready_views SET value = ? WHERE destination = ?', Buffer.from('broken'), 'news_global');
        const first = f.create();
        await first.prepareReader();
        assert.equal((await first.page(query)).rankingVersion, null);
        await first.start();
        assert.equal((await first.page(query)).rankingVersion, 'v1');
        await first.close();

        mutateFile(f.rankingFile, 'UPDATE sections SET value = ? WHERE destination = ?', Buffer.from('broken'), 'news_global');
        await f.publish('v2');
        const second = f.create();
        await second.start();
        assert.equal((await second.page({ ...query, latestVersion: 'v2', searchQuery: 'flood' })).rankingVersion, 'v2');
    });

test('startup sweeps ranking temps and unchanged input preserves the published file', { timeout: 15000 }, async t => {
    const f = await fixture(t);
    const temp = f.rankingFile + '.tmp-interrupted';
    const other = f.filename + '.tmp-unrelated';
    await writeFile(temp, 'interrupted');
    await writeFile(other, 'unrelated');
    const ranking = f.create();
    await ranking.prepareReader();
    await assert.rejects(stat(temp), { code: 'ENOENT' });
    assert.equal(await readFile(other, 'utf8'), 'unrelated');
    await ranking.start();
    const before = await stat(f.rankingFile);
    await f.publish('v1');
    assert.equal((await ranking.refresh()).reused, true);
    assert.equal((await stat(f.rankingFile)).ino, before.ino);
});

test('ready views use the same filter key for equivalent URL and keyword sets', async t => {
    const f = await fixture(t);
    const hidden = [report('North').link, report('South').link];
    await f.db.put('hiddenStates', JSON.stringify(hidden));
    const ranking = f.create();
    await ranking.start();
    const base = readRankingFile(f.rankingFile, 'stories');
    try {
        const key = storyFilterKey([hidden[1], hidden[0], hidden[1]], [], []);
        assert.equal(base.loadView('news_global', key).order.length, 1);
        assert.equal(storyFilterKey([], ['FlOoD', 'STORM'], []), storyFilterKey([], ['storm', 'flood', 'flood'], []));
    } finally { base.close(); }
});

test('builder defers for memory and active Smart work, then recovers from a failed write with backoff', { timeout: 15000 }, async t => {
    const f = await fixture(t);
    const blockedParent = join(f.root, 'blocked');
    await writeFile(blockedParent, 'occupied');
    const failures = [];
    const failed = Promise.withResolvers();
    let headroom = false;
    const ranking = f.create({ rankingFile: join(blockedParent, 'rank'), retryMs: 20, maxRetryMs: 40, hasHeadroom: () => headroom,
        onBuildError(error, backoff) {
            failures.push([error.message, backoff]);
            if (failures.length === 3) failed.resolve();
        } });
    let finished = false;
    const building = ranking.start().then(() => { finished = true; });
    await delay(65);
    assert.equal(failures.length, 0);
    await beginSmartRefresh();
    try {
        headroom = true;
        await delay(65);
        assert.equal(failures.length, 0);
        assert.equal((await ranking.page(query)).rankingVersion, null);
    } finally { endSmartRefresh(); }
    await failed.promise;
    assert.equal(finished, false);
    assert.deepEqual(failures.map(([, backoff]) => backoff), [20, 40, 40]);
    const newer = ranking.refresh();
    await rename(blockedParent, blockedParent + '-saved');
    await building;
    await newer;
    assert.equal((await ranking.page(query)).rankingVersion, 'v1');
});

test('a timed-out SQLite worker clears running and retries, leaving HTTP view work available', { timeout: 15000 }, async t => {
    const f = await fixture(t);
    const events = [];
    const timedOut = Promise.withResolvers();
    const ranking = f.create({ retryMs: 20, buildTimeoutMs: 5, onBuildError(error, backoff) {
        events.push([error.message, backoff]);
        if (events.length === 2) timedOut.resolve();
    } });
    await ranking.prepareReader();
    const building = ranking.start();
    await timedOut.promise;
    assert.deepEqual(events, [['Stories builder timed out', 20], ['Stories builder timed out', 40]]);
    assert.equal((await ranking.page(query)).rankingVersion, null);
    await ranking.close();
    await building;
});
