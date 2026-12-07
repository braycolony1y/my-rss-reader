import { AsyncLocalStorage } from 'node:async_hooks';

// Operations on the same collections retain their enqueue order. An interactive
// write may pass unrelated queued work. An active transaction keeps its lock.
export function createDatabaseTransactionQueue({ onSettled } = {}) {
    let active = null, activeSince = 0, activeDiagnostics, scheduled = false;
    const queued = [];
    let maxPending = 0, maxPendingBytes = 0, queuedBytes = 0;
    const snapshot = () => ({ pending: queued.length, pendingBytes: queuedBytes, maxPending, maxPendingBytes,
        active: active ? { ...active } : null });
    function drain() {
        scheduled = false;
        const { operation, keys, bytes, action, diagnostics, timing, resolve, reject, holderDiagnostics, runInContext } = queued.shift();
        queuedBytes -= bytes;
        activeSince = performance.now();
        active = { keys, bytes, action, waitMs: Math.round(activeSince - timing.enqueued), startedAt: Date.now() };
        activeDiagnostics = diagnostics;
        const started = activeSince;
        function finish() {
            active = null;
            activeDiagnostics = undefined;
            schedule();
            try {
                const { enqueued, ...ownership } = timing;
                onSettled?.({ ...ownership, action, waitMs: started - enqueued,
                    runMs: performance.now() - started }, diagnostics, holderDiagnostics);
            } catch {} // Diagnostics cannot change the operation's result.
        }
        runInContext(async () => {
            try {
                const value = await operation();
                finish();
                resolve(value);
            } catch (error) {
                finish();
                reject(error);
            }
        });
    }
    function schedule() {
        if (scheduled || active || !queued.length) return;
        scheduled = true;
        queueMicrotask(drain);
    }
    return {
        run(operation, { keys = [], bytes = 0, action, diagnostics, priority = false } = {}) {
            const enqueued = performance.now();
            const timing = { enqueued, enqueuedAt: Date.now(), depthAtEnqueue: queued.length + (active ? 1 : 0),
                holderAction: active?.action, holderElapsedMs: active ? enqueued - activeSince : undefined };
            const { promise, resolve, reject } = Promise.withResolvers();
            const item = { operation, keys, bytes, action, diagnostics, priority, timing,
                holderDiagnostics: activeDiagnostics, resolve, reject, runInContext: AsyncLocalStorage.snapshot() };
            let index = queued.length;
            if (priority) {
                while (index > 0) {
                    const earlier = queued[index - 1];
                    if (earlier.priority || !earlier.keys.length || earlier.keys.some(key => keys.includes(key))) break;
                    index--;
                }
            }
            queued.splice(index, 0, item);
            queuedBytes += bytes;
            maxPending = Math.max(maxPending, queued.length);
            maxPendingBytes = Math.max(maxPendingBytes, queuedBytes);
            schedule();
            return promise;
        },
        state: snapshot
    };
}
