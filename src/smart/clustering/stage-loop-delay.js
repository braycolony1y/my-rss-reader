import { performance } from 'node:perf_hooks';

const INTERVAL_MS = 20;
const MAX_SAMPLES = 30_000;

// Sample before dispatch so a worker's timing message can arrive after a stall.
// Both isolates share Node's monotonic time origin.
export function observeMainLoop({ onSample, retainSamples = true } = {}) {
    const gaps = [];
    let next = 0;
    let previous = performance.now();
    let previousCpu = process.threadCpuUsage?.();

    function sample() {
        const endedAt = performance.now();
        const cpu = process.threadCpuUsage?.();
        const gap = {
            startedAt: previous,
            endedAt,
            cpuMs: cpu ? (cpu.user - previousCpu.user + cpu.system - previousCpu.system) / 1000 : null
        };
        previous = endedAt;
        previousCpu = cpu;
        return gap;
    }

    const record = () => {
        const gap = sample();
        if (retainSamples) {
            gaps[next] = gap;
            next = (next + 1) % MAX_SAMPLES;
        }
        onSample?.(gap);
    };
    const timer = setInterval(record, INTERVAL_MS);
    timer.unref();

    return {
        longestGap(startedAt, endedAt) {
            // A worker message may win the race against the overdue timer.
            record();
            let ms = 0;
            let cpuMs = 0;
            for (const gap of gaps) {
                if (gap.endedAt <= startedAt || gap.startedAt >= endedAt) continue;
                const elapsed = gap.endedAt - gap.startedAt;
                if (elapsed > ms) {
                    ms = elapsed;
                    cpuMs = gap.cpuMs;
                }
            }
            return { ms, cpuMs };
        },
        stop() {
            clearInterval(timer);
            gaps.length = 0;
        }
    };
}
