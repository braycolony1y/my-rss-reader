import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { getActiveJobs } from '../runtime/coalesced-job.js';
import { observeMainLoop } from '../smart/clustering/stage-loop-delay.js';

const PRESSURE_POLL_MS = 2000;
const REPORT_WINDOW_MS = 60_000;
const MAX_COLLECTIONS = 256;
const rounded = ms => Math.round(ms * 10) / 10;
const overlap = (start, end, gap) =>
    Math.max(0, Math.min(end, gap.endedAt) - Math.max(start, gap.startedAt));

let spanSink;

// Only wrap synchronous work. A promise returned by work is timed through
// its synchronous prefix, so another task can never inherit this label.
export function measureLoopStage(label, work) {
    if (!spanSink) return work();
    const startedAt = performance.now();
    try { return work(); }
    finally { recordLoopStage(label, startedAt); }
}

export function recordLoopStage(label, startedAt, endedAt) {
    if (spanSink) spanSink(label, (endedAt ?? performance.now()) - startedAt);
}

function numberField(value) {
    return value?.trim() && Number.isFinite(Number(value)) ? Number(value) : null;
}

export function createCgroupMemoryReader(read = readFile) {
    const readText = filename => read(filename, 'utf8').catch(() => '');
    let directory;
    return async () => {
        directory ??= readText('/proc/self/cgroup').then(text => {
            const group = text.split('\n').find(line => line.startsWith('0::'))?.slice(3);
            return group ? join('/sys/fs/cgroup', group) : null;
        });
        const path = await directory;
        if (!path) return { high: null, someUs: null, fullUs: null, currentBytes: null };
        const [events, pressure, current] = await Promise.all([
            readText(join(path, 'memory.events')), readText(join(path, 'memory.pressure')),
            readText(join(path, 'memory.current'))
        ]);
        return {
            high: numberField(events.match(/^high\s+(\d+)$/m)?.[1]),
            someUs: numberField(pressure.match(/^some .*\btotal=(\d+)\b/m)?.[1]),
            fullUs: numberField(pressure.match(/^full .*\btotal=(\d+)\b/m)?.[1]),
            currentBytes: numberField(current)
        };
    };
}

function memoryDelta(before, after) {
    const delta = key => before?.[key] != null && after?.[key] != null && after[key] >= before[key]
        ? after[key] - before[key] : null;
    return {
        highDelta: delta('high'),
        pressureSomeUsDelta: delta('someUs'),
        pressureFullUsDelta: delta('fullUs'),
        currentBytes: after?.currentBytes ?? null,
        from: before?.at ?? null,
        to: after?.at ?? null
    };
}

export function startLoopGapMonitor({
    report = console.info, thresholdMs = 150, linesPerMinute = 30,
    observe = observeMainLoop, readMemory = createCgroupMemoryReader(), activeJobs = getActiveJobs
} = {}) {
    const origin = performance.timeOrigin;
    const spans = new Map();
    const collections = [];
    const logTimes = [];
    const reportTimers = new Set();
    let lastMemory, memoryRead, suppressed = 0, stopped = false;
    // Completed synchronous spans all fall inside the current sampling window.
    const sink = (label, duration) => spans.set(label, (spans.get(label) ?? 0) + duration);
    spanSink = sink;

    function refreshMemory() {
        if (memoryRead) return memoryRead;
        memoryRead = Promise.resolve().then(readMemory).then(values => {
            lastMemory = { ...values, at: Math.round(origin + performance.now()) };
            return lastMemory;
        }, () => null).finally(() => { memoryRead = null; });
        return memoryRead;
    }

    function emitGap(gap, durations) {
        const before = lastMemory;
        // If a periodic sample was already pending when the gap ended, read
        // again so the second observation was requested after the gap.
        const after = memoryRead ? memoryRead.then(refreshMemory) : refreshMemory();
        const start = Math.round(origin + gap.startedAt);
        const end = Math.round(origin + gap.endedAt);
        const data = {
            start, end, durationMs: rounded(gap.endedAt - gap.startedAt),
            cpuMs: gap.cpuMs == null ? null : rounded(gap.cpuMs),
            stages: Object.fromEntries([...durations].map(([label, ms]) => [label, rounded(ms)])),
            jobs: [...new Set(activeJobs().filter(job => job.startedAt <= end).map(job => job.name))]
        };
        if (suppressed) {
            data.suppressed = suppressed;
            suppressed = 0;
        }
        // GC entries are delivered asynchronously by PerformanceObserver.
        const timer = setTimeout(async () => {
            reportTimers.delete(timer);
            const gcMs = collections.reduce((ms, entry) => ms + overlap(entry[0], entry[1], gap), 0);
            const current = await after;
            if (!stopped) report('[LOOP GAP]', JSON.stringify({
                ...data, gcMs: rounded(gcMs), cgroup: memoryDelta(before, current)
            }));
        }, 25).unref();
        reportTimers.add(timer);
    }

    const sampler = observe({ retainSamples: false, onSample(gap) {
        while (logTimes.length && logTimes[0] <= gap.endedAt - REPORT_WINDOW_MS) logTimes.shift();
        if (gap.endedAt - gap.startedAt > thresholdMs) {
            if (logTimes.length < linesPerMinute) {
                logTimes.push(gap.endedAt);
                emitGap(gap, spans);
            } else {
                suppressed++;
            }
        } else if (suppressed && logTimes.length < linesPerMinute) {
            report('[LOOP GAP]', JSON.stringify({ suppressed }));
            suppressed = 0;
        }
        spans.clear();
    } });
    const pressureTimer = setInterval(refreshMemory, PRESSURE_POLL_MS).unref();
    void refreshMemory();
    return {
        recordCollection(start, duration) {
            collections.push([start, start + duration]);
            if (collections.length > MAX_COLLECTIONS) collections.shift();
        },
        stop() {
            stopped = true;
            if (spanSink === sink) spanSink = null;
            sampler.stop();
            clearInterval(pressureTimer);
            for (const timer of reportTimers) clearTimeout(timer);
            reportTimers.clear();
        }
    };
}
