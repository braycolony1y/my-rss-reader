import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { articleTimeline, articleVerdict, formatArticleReport, parseArguments, readArticleTraces } from '../scripts/debug-article.mjs';
import { BACKGROUND_TRACE_FILE, TRACE_FILE } from '../src/diagnostics/article-trace.js';

const url = 'https://voz.vn/t/thread.1303875';
const reader = `https://rss.cht.edu.vn/#category/Forum?article=${encodeURIComponent(url)}`;
const cutoff = 1796083200000;
const exec = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/debug-article.mjs', import.meta.url));
const page2 = url + '/page-2';
const mismatch = 'The source returned page 1 instead of the requested page';
const badFetch = `[ARTICLE FETCH FAILED] ${JSON.stringify({
    url: page2 + '?token=secret-testing', strategy: 'opencli-fetch', error: mismatch
})}`;

function journalLine(second, message) {
    return `${new Date(cutoff + second * 1000).toISOString()} instance node[800]: ${message}`;
}

async function fakeJournal(t, journal) {
    const dir = await mkdtemp(path.join(tmpdir(), 'article-cli-fallback-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(path.join(dir, 'journal.log'), journal.join('\n') + '\n');
    await writeFile(path.join(dir, 'journalctl'), `#!${process.execPath}
const { readFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (!args.includes('--reverse') || !args.includes('--output=short-iso') || !args.includes('rss-reader.service')) process.exit(42);
const grep = new RegExp(args.find(arg => arg.startsWith('--grep=')).slice(7), 'i');
const limit = Number(args.find(arg => arg.startsWith('--lines=')).slice(8));
const lines = readFileSync(__dirname + '/journal.log', 'utf8').trimEnd().split('\\n');
const entries = lines.reverse().filter(line => grep.test(line.split('node[800]: ')[1])).slice(0, limit);
process.stdout.write(entries.length ? entries.join('\\n') + '\\n' : '-- No entries --\\n');
`, { mode: 0o700 });
    return {
        dir,
        run: async (...args) => (await exec(process.execPath, [script, reader, '--since', '24h', ...args], {
            env: { ...process.env, RSS_ARTICLE_DIAGNOSTICS_DIR: dir, PATH: dir + path.delimiter + process.env.PATH }
        })).stdout
    };
}

test('loads rotated JSONL fixture, correlates timing, highlights gaps, and explains queue and cooldown', async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'article-cli-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const fixture = new URL('./fixtures/article-traces.jsonl', import.meta.url);
    for (const suffix of ['', '.1']) await copyFile(fixture, path.join(dir, 'article-traces.jsonl' + suffix));
    const args = parseArguments([reader, '--since', '1h', '--json'], cutoff + 3_600_000);
    assert.deepEqual(args, { url, cutoff, since: '1h', json: true, limit: 40, verbose: false });
    assert.throws(() => parseArguments([url, '--since', '--json']), /positive/);
    assert.throws(() => parseArguments(['https://rss.cht.edu.vn/#board']), /\?article=/);
    assert.throws(() => parseArguments(['https://custom.example/#category/Forum']), /\?article=/);
    assert.equal(parseArguments(['https://publisher.example/article#section']).url, 'https://publisher.example/article');
    assert.equal(parseArguments([reader, '--limit', '7', '--verbose']).limit, 7);
    assert.equal(parseArguments([reader, '--limit', '7', '--verbose']).verbose, true);
    for (const invalid of ['0', '-1', '1.5', '1e2', '9007199254740992', undefined]) {
        assert.throws(() => parseArguments(invalid === undefined ? [reader, '--limit'] : [reader, '--limit', invalid]), /positive integer/);
    }
    const entries = await readArticleTraces(dir, url, cutoff);
    const [opened, prefetch] = entries.traces;
    assert.deepEqual(entries.traces.map(trace => trace.id), ['open-1', 'prefetch-1']);
    assert.equal(opened.client.renderMs, 43030);
    assert.equal(entries.clientOnly[0].outcome, 'local-cache');
    assert.equal(articleVerdict(opened), 'Waited 41s in the voz.vn shared browser queue behind 6 queued background jobs (1 active at enqueue).');
    assert.match(articleVerdict(prefetch), /Cooldown paused background fetching for voz.vn/);
    assert.ok(articleTimeline(opened).some(point => point.gap === 580));
    assert.deepEqual((await readArticleTraces(dir, url + '?page=2', cutoff)).traces.map(trace => trace.id), ['open-1', 'prefetch-1']);
    assert.equal((await readArticleTraces(dir, url, cutoff + 45_000)).traces.length, 0);
    const output = formatArticleReport({ ...args, ...entries });
    assert.match(output, /\+\s*12ms\s+start shared browser queue/);
    assert.match(output, /580ms outside recorded spans/);
    assert.match(output, /first DOM content \+42\.99s|first DOM content \+43s/);
    assert.match(output, /Verdict — Waited 41s/);
});

test('reports the SQLite holder when a queue wait dominates the snapshot check', () => {
    const trace = {
        id: 'db-stall', url, startedAt: cutoff, userInitiated: true,
        events: [
            { name: 'snapshot.check', atMs: 45, durationMs: 10_500 },
            { name: 'db.queue', atMs: 10_515, action: 'cacheInfo', waitMs: 10_400, runMs: 55,
                depthAtEnqueue: 2, holderAction: 'put', holderElapsedMs: 10_200, holderKey: 'smartClusters' },
            { name: 'cache.lookup', atMs: 10_555, durationMs: 4 }
        ],
        response: { outcome: 'ok', totalMs: 10_570 }
    };
    const verdict = 'Waited 10.4s in the SQLite queue behind put [smartClusters] (already running 10.2s at enqueue).';
    assert.equal(articleVerdict(trace), verdict);
    const output = formatArticleReport({ url, since: '24h', traces: [trace], clientOnly: [] });
    assert.match(output, /\+\s*45ms\s+start deleted-source snapshot check/);
    assert.match(output, /\+\s*60ms\s+start SQLite queue · cacheInfo/);
    assert.match(output, /\+\s*10460ms\s+end SQLite queue · cacheInfo behind put \[smartClusters\] .* · 2 ahead at enqueue · ran 55ms \(10\.4s\)/);
    assert.ok(output.includes(`Verdict — ${verdict}`));
    assert.doesNotMatch(output, /outside recorded spans/);

    trace.events.push(
        { name: 'cache.write', atMs: 10_569, durationMs: 30_000, outcome: 'ok' },
        { name: 'db.queue', atMs: 40_570, action: 'cachePut', waitMs: 29_999, runMs: 2 }
    );
    assert.equal(articleVerdict(trace), verdict);
    const withDeferredWrite = formatArticleReport({ url, since: '24h', traces: [trace], clientOnly: [] });
    assert.ok(withDeferredWrite.indexOf('response · ok') < withDeferredWrite.indexOf('end cache write'));
    trace.events.splice(-2);

    trace.events.push({ name: 'browser.page-fetch', atMs: 10_560, durationMs: 15_000 });
    trace.response.totalMs = 25_565;
    assert.equal(articleVerdict(trace), 'OpenCLI browser page took 15s.');
});

test('finds VOZ page URLs across both rotations and keeps the stored fetch URLs', async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'article-cli-pages-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const fetched = [url, url + '/page-2', 'https://www.voz.vn/t/renamed.1303875/?page=3', url + '/page-4'];
    const files = [TRACE_FILE, TRACE_FILE + '.1', BACKGROUND_TRACE_FILE, BACKGROUND_TRACE_FILE + '.1'];
    const records = fetched.map((url, index) => ({
        type: 'article', id: String(index), url, startedAt: cutoff + index,
        events: [], response: { totalMs: 1, outcome: 'ok' }
    }));
    records[3].aliases = [fetched[3]];
    records[3].url = 'https://example.org/wrapper';
    for (let i = 0; i < files.length; i++) {
        await writeFile(path.join(dir, files[i]), JSON.stringify(records[i]) + '\n');
    }
    for (const input of [reader, url + '/page-2', url + '?page=2', 'https://www.voz.vn/threads/1303875/page-7']) {
        const args = parseArguments([input], cutoff + 86_400_000);
        const report = await readArticleTraces(dir, args.url, cutoff);
        assert.deepEqual(report.traces.map(trace => trace.id), ['3', '2', '1', '0']);
        assert.deepEqual(report.traces.map(trace => trace.url), records.map(record => record.url).reverse());
        const text = formatArticleReport({ ...args, ...report });
        assert.ok(fetched.every(value => text.includes(value)));
    }
    assert.equal((await readArticleTraces(dir, 'https://example.org/wrapper?page=2', cutoff)).traces.length, 0);
});

test('explains shared browser challenge, fallback sequence, and client-side delay', () => {
    assert.match(articleVerdict({
        events: [{ name: 'browser.verification', atMs: 4, durationMs: 11000, challenge: true }],
        response: { totalMs: 11004, outcome: 'error' }
    }), /Publisher verification.*11s/);
    assert.match(articleVerdict({
        events: [{ name: 'strategy', atMs: 0, durationMs: 14, strategy: 'direct', status: 403 },
            { name: 'strategy', atMs: 14, durationMs: 12000, strategy: 'opencli' }],
        response: { totalMs: 12014, outcome: 'ok', winner: 'opencli' }
    }), /direct HTTP 403 14ms → opencli 12s/);
    assert.match(articleVerdict({
        events: [], client: { renderMs: 2210 }, response: { totalMs: 210, winner: 'cache' }
    }), /render frame 2s after/);
});

test('CLI uses private state and redacted journal fallback when trace files are absent', async t => {
    const { dir, run } = await fakeJournal(t, [
        journalLine(0, 'article https://www.voz.vn/t/renamed.1303875/?page=3&token=secret-testing'),
        journalLine(1, 'queue thread 1303875'),
        journalLine(2, 'unrelated https://voz.vn/t/other.21303875/page-2')
    ]);
    await writeFile(path.join(dir, 'article-state.json'), JSON.stringify({
        at: Date.now(), browser: { 'https://voz.vn': { ready: true, pending: 2 } },
        queues: { 'https://voz.vn': { reading: { pending: 3 } } },
        cooldowns: { 'voz.vn': { until: Date.now() + 60_000 } }
    }));
    const stdout = await run('--json');
    const output = JSON.parse(stdout);
    assert.deepEqual(output.traces, []);
    assert.deepEqual(output.journal.lines.map(entry => entry.exact), [true, false]);
    assert.equal(output.journal.lines[0].url, 'https://www.voz.vn/t/renamed.1303875/?page=3');
    assert.doesNotMatch(stdout, /secret-testing|unrelated/);
    assert.equal(output.current['https://voz.vn'].browser['https://voz.vn'].pending, 2);
    assert.ok(output.current['https://voz.vn'].cooldown.until > Date.now());
});

test('journal fallback preserves article failures and nearby host context under periodic noise', async t => {
    const fixture = [
        journalLine(0, '[OPENCLI FETCH] stale host history for https://voz.vn'),
        journalLine(55, '[FETCH LANE] START p4 background https://voz.vn waitedMs=876'),
        journalLine(56, '[OPENCLI FETCH] Direct profile fetch failed for https://voz.vn: status=403 challenge=true'),
        journalLine(57, '[OPENCLI FETCH] Direct profile fetch failed for https://elsewhere.test: status=403'),
        journalLine(58, '[OPENCLI FETCH] misleading host https://voz.vn.evil.test: status=403'),
        journalLine(59, '[OPENCLI FETCH] unrelated thread https://voz.vn/t/other.21303875/page-2: challenge=true'),
        ...Array.from({ length: 36 }, (_, i) => journalLine(60 + i, badFetch)),
        journalLine(96, `[ARTICLE TRACE] trace-01 ${page2} total=1800ms winner=-`),
        journalLine(97, `${url}/page-3 [direct]: Network timeout`),
        journalLine(98, badFetch),
        journalLine(99, '[AUTO CACHE] Background fetching for voz.vn is paused after publisher verification.'),
        journalLine(100, '[OPENCLI LEASE] Pinned/heartbeat viewer for https://voz.vn; leases=1'),
        ...Array.from({ length: 85 }, (_, i) => journalLine(101 + i, '[CACHE TICK] {"hotLane":"voz.vn:thread:1303875"}')),
        journalLine(200, '[FETCH LANE] START p0 unrelated later https://voz.vn waitedMs=25')
    ];
    const { run } = await fakeJournal(t, fixture);
    const output = await run();
    assert.doesNotMatch(output, /CACHE TICK|Pinned\/heartbeat|secret-testing|stale host history|elsewhere|misleading host|unrelated/);
    assert.match(output, /\[host context\].*\[FETCH LANE\].*waitedMs=876/);
    assert.match(output, /\[host context\].*\[OPENCLI FETCH\].*status=403/);
    assert.match(output, /\[host context\].*\[AUTO CACHE\].*paused/);
    assert.match(output, /\[ARTICLE FETCH FAILED\].* ×36\n/);
    assert.match(output, /37× The source returned page 1 instead of the requested page \(opencli-fetch, page-2\)/);
    assert.match(output, /1× Network timeout \(direct, page-3\)/);
    assert.match(output, /Newest failure — 2026-12-01T00:01:38\.000Z.*opencli-fetch, page-2/);
    assert.match(output, /Verdict — The latest matching fetch returned a different page than requested/);

    const { journal } = JSON.parse(await run('--limit', '3', '--json'));
    assert.deepEqual(journal.lines.map(line => line.scope), ['article', 'article', 'article']);
    assert.match(journal.lines[0].text, /\[ARTICLE TRACE\]/);
    assert.match(journal.lines[1].text, /Network timeout/);
    assert.equal(journal.lines[2].url, page2);
    assert.equal(journal.errors[0].count, 37);
    assert.equal(journal.newestFailure.url, page2);

    const verbose = await run('--verbose');
    assert.match(verbose, /\[periodic\].*Pinned\/heartbeat/);
    assert.match(verbose, /\[periodic\].*\[CACHE TICK\].* ×85/);
});

test('journal fallback displays the newest 40 groups in order by default and recognizes a later success', async t => {
    const { run } = await fakeJournal(t, [
        journalLine(0, badFetch),
        ...Array.from({ length: 43 }, (_, i) => journalLine(i + 1, `[ARTICLE TRACE] trace-${i + 1} ${page2} total=700ms winner=-`)),
        journalLine(44, `[ARTICLE FETCH SUCCEEDED] ${JSON.stringify({ url: page2, strategy: 'opencli-fetch' })}`)
    ]);
    const { journal } = JSON.parse(await run('--json'));
    assert.equal(journal.lines.length, 40);
    assert.match(journal.lines[0].text, /\[ARTICLE TRACE\] trace-5 /);
    assert.match(journal.lines.at(-1).text, /\[ARTICLE FETCH SUCCEEDED\]/);
    assert.equal(journal.errors[0].count, 1);
    assert.match(journal.verdict, /succeeded after the latest recorded failure/);
});

test('journal fallback includes slow SQLite jobs near matching article activity', async t => {
    const { run } = await fakeJournal(t, [
        journalLine(0, '[DB QUEUE SLOW] action=patchEntries waitMs=2 runMs=2000 depth=0 holder=-'),
        journalLine(55, '[DB QUEUE SLOW] action=cacheInfo waitMs=10400 runMs=55 depth=2 holder=put holderElapsedMs=200 workerMs=45 mainMs=10 postMs=0 phases=cacheInfo=45 keys=- holderKey=smartClusters'),
        journalLine(58, `[ARTICLE TRACE] trace-01 ${page2} total=10500ms winner=cache`),
        journalLine(95, '[DB QUEUE SLOW] action=cacheRemove waitMs=10 runMs=5000 depth=0 holder=-')
    ]);
    const { journal } = JSON.parse(await run('--json'));
    assert.deepEqual(journal.lines.map(line => line.scope), ['database context', 'article']);
    assert.match(journal.lines[0].text, /action=cacheInfo .*holder=put holderElapsedMs=200 workerMs=45 mainMs=10 postMs=0 phases=cacheInfo=45 keys=- holderKey=smartClusters$/);
    assert.equal(journal.lines[0].exact, false);
    assert.deepEqual(journal.errors, []);
});

test('journal fallback preserves recent complete lines when the journal hits the byte cap', async t => {
    const { run } = await fakeJournal(t, [
        journalLine(0, `[ARTICLE TRACE] ${url} ${'x'.repeat(2 * 1024 * 1024)}`),
        journalLine(1, badFetch)
    ]);
    const { journal } = JSON.parse(await run('--json'));
    assert.equal(journal.error, 'Journal scan reached the byte limit.');
    assert.equal(journal.lines.length, 1);
    assert.equal(journal.lines[0].url, page2);
    assert.equal(journal.errors[0].count, 1);
});
