import { parentPort, workerData } from 'node:worker_threads';
import { readRankingFile } from './story-ranking-file.js';
import { createStoryViews, pendingStoryPage } from './story-views.js';

const { rankingFile, mode } = workerData;
const views = createStoryViews();
const active = new Map();
const invalid = identity => parentPort.postMessage({ invalid: identity });
const load = () => views.install(readRankingFile(rankingFile, mode, invalid));
let barrier = Promise.resolve();
load();

parentPort.on('message', ({ id, type, query }) => {
    if (type === 'cancel') {
        active.get(id)?.controller.abort();
        return;
    }
    if (type === 'refresh' || type === 'clear') {
        const earlier = [...active.values()].map(task => task.done);
        barrier = barrier.then(() => Promise.all(earlier)).then(() => {
            if (type === 'clear') views.clear();
            load();
        });
        barrier.then(() => parentPort.postMessage({ id }), error => parentPort.postMessage({ id, error: error.message }));
        return;
    }
    const controller = new AbortController();
    const done = barrier.then(() => {
        controller.signal.throwIfAborted();
        return views.page(query, controller.signal);
    }).then(result => {
        if (!controller.signal.aborted) parentPort.postMessage({ id, result });
    }, error => {
        if (error.code === 'STORIES_RANKING_READ') {
            const { base } = error;
            // Drop the bad base once existing reads have unwound. Subsequent
            // requests wait for this barrier and never pin the damaged file.
            const earlier = [...active.values()].map(task => task.done);
            barrier = barrier.then(() => Promise.all(earlier)).then(() => views.discard(base));
            invalid(base.identity);
            if (!controller.signal.aborted) parentPort.postMessage({ id, result: pendingStoryPage(query) });
        } else if (!controller.signal.aborted) parentPort.postMessage({ id, error: error.message });
    }).finally(() => active.delete(id));
    active.set(id, { controller, done });
});

parentPort.postMessage({ ready: true });
