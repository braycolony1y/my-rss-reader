import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { setTimeout as wait } from 'node:timers/promises';
import { createCgroupMemoryReader, measureLoopStage, startLoopGapMonitor } from '../src/observability/loop-gap.js';

test('real timer reports a synchronous gap, records GC, and excludes a stage across an await', async () => {
    let resolve, log;
    const reported = new Promise(r => { resolve = r; });
    let reads = 0;
    const monitor = startLoopGapMonitor({
        report: (prefix, json) => { log = [prefix, JSON.parse(json)]; resolve(); },
        readMemory: async () => ({ high: reads++, someUs: reads * 100, fullUs: reads * 10, currentBytes: 2048 }),
        activeJobs: () => [{ name: 'rss-refresh', startedAt: 0 }]
    });
    try {
        await wait(25);
        const interleaved = measureLoopStage('short-prefix', async () => { await wait(4); });
        measureLoopStage('fixture-block', () => {
            const start = performance.now();
            monitor.recordCollection(start + 10, 25);
            while (performance.now() - start < 165) { /* simulate one blocking callback */ }
        });
        // The production sampler and report grace timer are both unref'd.
        await Promise.race([reported, wait(750)]);
        await interleaved;
        assert.equal(log[0], '[LOOP GAP]');
        const gap = log[1];
        assert.ok(gap.durationMs > 150);
        assert.ok(Math.abs(gap.end - gap.start - gap.durationMs) < 2);
        assert.ok(gap.cpuMs > 0 && gap.cpuMs <= gap.durationMs + 5);
        assert.ok(gap.stages['fixture-block'] >= 165);
        assert.ok((gap.stages['short-prefix'] || 0) < 20);
        assert.equal(gap.gcMs, 25);
        assert.deepEqual(gap.jobs, ['rss-refresh']);
        assert.equal(gap.cgroup.highDelta, 1);
        assert.equal(gap.cgroup.pressureSomeUsDelta, 100);
        assert.equal(gap.cgroup.pressureFullUsDelta, 10);
        assert.equal(gap.cgroup.currentBytes, 2048);
    } finally { monitor.stop(); }
});

test('gap reporting uses a rolling quota and accounts for suppressed gaps after a burst', async () => {
    let sample;
    const reports = [];
    const monitor = startLoopGapMonitor({
        observe: ({ onSample }) => { sample = onSample; return { stop() {} }; },
        report: (prefix, json) => reports.push([prefix, JSON.parse(json)]),
        readMemory: async () => ({})
    });
    try {
        monitor.recordCollection(-10, 30);
        for (let i = 0; i <= 31; i++) sample({startedAt: i * 170, endedAt: (i + 1) * 170, cpuMs: 90});
        sample({startedAt: 5440, endedAt: 5460, cpuMs: 0});
        await wait(75);
        assert.equal(reports.length, 30);
        assert.ok(reports.every(([prefix, gap]) => prefix === '[LOOP GAP]' && gap.durationMs === 170));
        assert.equal(reports[0][1].gcMs, 20);
        assert.equal(reports[1][1].gcMs, 0);
        assert.equal(reports[0][1].cgroup.currentBytes, null);
        sample({startedAt: 60200, endedAt: 60220, cpuMs: 0});
        assert.deepEqual(reports.at(-1), ['[LOOP GAP]', {suppressed: 2}]);
    } finally { monitor.stop(); }
});

test('cgroup sampling uses independent nullable fields when pressure or the entire hierarchy is missing', async () => {
    const path = '/sys/fs/cgroup/example';
    const files = new Map([['/proc/self/cgroup', '0::/example\n'], [path + '/memory.events', 'low 0\nhigh 8\nmax 1\n'],
        [path + '/memory.current', '0\n']]);
    const read = createCgroupMemoryReader(async file => {
        if (!files.has(file)) throw Object.assign(Error('missing fixture file'), { code: 'ENOENT' });
        return files.get(file);
    });
    assert.deepEqual(await read(), { high: 8, someUs: null, fullUs: null, currentBytes: 0 });
    files.set(path + '/memory.pressure', 'some avg10=0.10 avg60=0.00 avg300=0.00 total=1234\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=260\n');
    assert.deepEqual(await read(), { high: 8, someUs: 1234, fullUs: 260, currentBytes: 0 });
    const missing = createCgroupMemoryReader(async () => { throw Error('no cgroup'); });
    assert.deepEqual(await missing(), { high: null, someUs: null, fullUs: null, currentBytes: null });
});
