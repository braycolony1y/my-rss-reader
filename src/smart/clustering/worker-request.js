import { measureLoopStage } from '../../observability/loop-gap.js';
import { MessageChannel } from 'node:worker_threads';
import { observeMainLoop } from './stage-loop-delay.js';

// A dead worker cannot publish a result. Release its listeners and caller on
// every terminal path so a refresh does not retain its corpus indefinitely.
export function requestClusterWorker(worker, input, onProgress) {
    return new Promise((resolve, reject) => {
        const channel = input.compactResult ? new MessageChannel() : null;
        const mainLoop = observeMainLoop();
        const groups = { autoMergedClusters: [], ambiguousGroups: [] };
        let settled = false;
        const cleanup = () => {
            mainLoop.stop();
            worker.off('message', message);
            worker.off('error', error);
            worker.off('exit', exit);
            channel?.port1.close();
            channel?.port2.close();
        };
        const finish = (failure, result) => {
            if (settled) return;
            settled = true;
            cleanup();
            failure ? reject(failure) : resolve(result);
        };
        const error = failure => finish(failure);
        const exit = code => finish(new Error(`Smart clustering worker exited ${code} before returning a result`));
        const message = msg => {
            try {
                if (msg.type === 'progress') onProgress(msg.progress);
                else if (msg.type === 'embeddingsTiming') {
                    const { startedAt, endedAt, durationMs, workerDelayMs, longestSync } = msg.timing;
                    const mainGap = mainLoop.longestGap(startedAt, endedAt);
                    mainLoop.stop();
                    console.log(`[SMART PERFORMANCE] stage=embeddings durationMs=${durationMs} maxEventLoopDelayMs=${Math.round(mainGap.ms)} mainThreadCpuMs=${mainGap.cpuMs == null ? 'n/a' : Math.round(mainGap.cpuMs)} workerMaxEventLoopDelayMs=${workerDelayMs} longestWorkerSync=${longestSync.label ?? 'n/a'}:${longestSync.ms.toFixed(1)}ms`);
                }
                else if (msg.type === 'result') {
                    if (msg.result?.batchedResult) {
                        const { batchedResult, ...metadata } = msg.result;
                        finish(null, { ...groups, ...metadata });
                    } else finish(null, msg.result);
                }
                else if (msg.type === 'error') finish(new Error(msg.error));
            } catch (failure) { finish(failure); }
        };
        worker.on('message', message);
        worker.once('error', error);
        worker.once('exit', exit);
        if (channel) {
            channel.port1.on('message', batch => {
                try {
                    measureLoopStage('smart.cluster-result-join', () => groups[batch.key].push(...batch.groups));
                    // Let HTTP and timers run before another batch can arrive.
                    setImmediate(() => { if (!settled) channel.port1.postMessage(null); });
                } catch (failure) { finish(failure); }
            });
        }
        try {
            measureLoopStage('smart.cluster-send', () => {
                if (channel) worker.postMessage({ ...input, resultPort: channel.port2 }, [channel.port2]);
                else worker.postMessage(input);
            });
        } catch (failure) { finish(failure); }
    });
}
