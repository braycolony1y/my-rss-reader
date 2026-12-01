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

test('loads rotated JSONL fixture, correlates timing, highlights gaps, and explains queue and cooldown', async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'article-cli-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const fixture = new URL('./fixtures/article-traces.jsonl', import.meta.url);
    for (const suffix of ['', '.1']) await copyFile(fixture, path.join(dir, 'article-traces.jsonl' + suffix));
    const args = parseArguments([reader, '--since', '1h', '--json'], cutoff + 3_600_000);
    assert.deepEqual(args, { url, cutoff, since: '1h', json: true });
    assert.throws(() => parseArguments([url, '--since', '--json']), /positive/);
    assert.throws(() => parseArguments(['https://rss.cht.edu.vn/#board']), /\?article=/);
    assert.throws(() => parseArguments(['https://custom.example/#category/Forum']), /\?article=/);
    assert.equal(parseArguments(['https://publisher.example/article#section']).url, 'https://publisher.example/article');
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
    const dir = await mkdtemp(path.join(tmpdir(), 'article-cli-fallback-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(path.join(dir, 'journalctl'), `#!/bin/sh
case "$*" in
  *"--grep=(^|[^0-9])1303875([^0-9]|$)"*) ;;
  *) exit 42 ;;
esac
printf "%s\\n" "article https://www.voz.vn/t/renamed.1303875/?page=3&token=secret-testing" "queue thread 1303875" "unrelated https://voz.vn/t/other.21303875/page-2"
`, { mode: 0o700 });
    await writeFile(path.join(dir, 'article-state.json'), JSON.stringify({
        at: Date.now(), browser: { 'https://voz.vn': { ready: true, pending: 2 } },
        queues: { 'https://voz.vn': { reading: { pending: 3 } } },
        cooldowns: { 'voz.vn': { until: Date.now() + 60_000 } }
    }));
    const { stdout } = await exec(process.execPath, [script, reader, '--since', '24h', '--json'], {
        env: { ...process.env, RSS_ARTICLE_DIAGNOSTICS_DIR: dir, PATH: dir + ':' + process.env.PATH }
    });
    const output = JSON.parse(stdout);
    assert.deepEqual(output.traces, []);
    assert.deepEqual(output.journal.lines.map(entry => entry.exact), [true, false]);
    assert.equal(output.journal.lines[0].url, 'https://www.voz.vn/t/renamed.1303875/?page=3');
    assert.doesNotMatch(stdout, /secret-testing|unrelated/);
    assert.equal(output.current['https://voz.vn'].browser['https://voz.vn'].pending, 2);
    assert.ok(output.current['https://voz.vn'].cooldown.until > Date.now());
});
