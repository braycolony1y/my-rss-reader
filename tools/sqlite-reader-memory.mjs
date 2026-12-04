import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { createSqliteDatabaseStore } from '../src/database/sqlite/store.js';

// Run manually with nice -n 19 node tools/sqlite-reader-memory.mjs.
const root = await fs.mkdtemp(path.join(tmpdir(), 'sqlite-reader-memory-'));
const store = createSqliteDatabaseStore({ root });
const db = store.env.RSS_DATA;
const postMessage = Worker.prototype.postMessage;
const mib = 1024 * 1024;
const key = 'smartClusters';

function makeFixture() {
    const text = 'Việt Nam đang cập nhật những thông tin mới nhất về kinh tế và công nghệ. '.repeat(55);
    const hash = createHash('sha256');
    const parts = ['['];
    hash.update('[');
    let bytes = 2;
    for (let id = 0; bytes < 50 * mib; id++) {
        const row = (id ? ',' : '') + JSON.stringify({
            link: `https://example.test/story/${id}`,
            title: `Những diễn biến mới ${id}`,
            excerpt: text,
            relatedArticles: [{ link: `https://example.test/member/${id}`, content: text }]
        });
        parts.push(row);
        bytes += Buffer.byteLength(row);
        hash.update(row);
    }
    parts.push(']');
    return { parts, bytes, digest: hash.update(']').digest('hex') };
}

try {
    const fixture = makeFixture();
    await fs.writeFile(path.join(root, 'database.json'), JSON.stringify({ feeds: '[]', articles: '[]' }));
    await db.putJsonParts(key, fixture.parts);
    fixture.parts.length = 0;
    // Warm both read lanes so startup is outside the measured read.
    await db.get('feeds');
    let snapshot, sampling, done = false, limits;
    const samples = [];
    Worker.prototype.postMessage = function (message, transfer) {
        if (message.action === 'cacheList') snapshot = this;
        if (message.action === 'get' && message.args.key === key) {
            assert.equal(message.args.batchPort, undefined);
            assert.equal(this, snapshot);
            limits = this.resourceLimits;
            assert.equal(limits.maxOldGenerationSizeMb, 384);
            sampling = (async () => {
                do {
                    samples.push(await this.getHeapStatistics());
                    if (!done) await delay(2);
                } while (!done);
                samples.push(await this.getHeapStatistics());
            })();
        }
        return postMessage.call(this, message, transfer);
    };
    await db.cacheList('article_cache/');
    const started = performance.now();
    let result;
    // Idle SQLite workers are unref'ed. Keep the process alive for the final
    // statistics response after the read completes.
    const keepAlive = setInterval(() => {}, 1000);
    try { result = await db.get(key); }
    finally {
        done = true;
        try { await sampling; }
        finally { clearInterval(keepAlive); }
    }
    const readMs = Math.round(performance.now() - started);
    assert.equal(Buffer.byteLength(result), fixture.bytes);
    assert.equal(createHash('sha256').update(result).digest('hex'), fixture.digest);
    const peak = field => Math.max(...samples.map(sample => sample[field]));
    console.log(JSON.stringify({
        lane: 'snapshot',
        fixtureBytes: fixture.bytes,
        readMs,
        samples: samples.length,
        oldGenerationLimitMiB: limits.maxOldGenerationSizeMb,
        heapSizeLimitBytes: samples[0].heap_size_limit,
        peakUsedHeapBytes: peak('used_heap_size'),
        peakTotalHeapBytes: peak('total_heap_size'),
        peakExternalBytes: peak('external_memory'),
        peakUsedHeapAndExternalBytes: Math.max(...samples.map(sample => sample.used_heap_size + sample.external_memory))
    }, null, 2));
} finally {
    Worker.prototype.postMessage = postMessage;
    try { await store.close(); }
    finally { await fs.rm(root, { recursive: true, force: true }); }
}
