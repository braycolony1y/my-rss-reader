// The existing database mutex, with bounded ownership diagnostics. No second
// scheduling policy: operations retain the same FIFO completion semantics.
export function createDatabaseTransactionQueue({ onSettled } = {}) {
    let tail = Promise.resolve(), active = null, activeSince = 0;
    let pending = 0, maxPending = 0, maxPendingBytes = 0, queuedBytes = 0;
    const snapshot = () => ({ pending, pendingBytes: queuedBytes, maxPending, maxPendingBytes, active: active ? { ...active } : null });
    return {
        run(operation, { keys = [], bytes = 0, action } = {}) {
            const enqueuedAt = Date.now();
            const enqueued = performance.now();
            const depthAtEnqueue = pending + (active ? 1 : 0);
            const holderAction = active?.action;
            const holderElapsedMs = active ? enqueued - activeSince : undefined;
            pending++;
            queuedBytes += bytes;
            maxPending = Math.max(maxPending, pending);
            maxPendingBytes = Math.max(maxPendingBytes, queuedBytes);
            let release;
            const previous = tail;
            tail = new Promise(resolve => { release = resolve; });
            return previous.then(() => {
                pending--;
                queuedBytes -= bytes;
                activeSince = performance.now();
                active = { keys, bytes, action, waitMs: Math.round(activeSince - enqueued), startedAt: Date.now() };
                return operation();
            }).finally(() => {
                const started = activeSince;
                active = null;
                release();
                if (onSettled) {
                    try {
                        onSettled({ action, enqueuedAt, waitMs: started - enqueued, runMs: performance.now() - started,
                            depthAtEnqueue, holderAction, holderElapsedMs });
                    } catch {} // Diagnostics cannot change the operation's result.
                }
            });
        },
        state:snapshot
    };
}
