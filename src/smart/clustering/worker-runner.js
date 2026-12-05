import { once } from 'node:events';
import { clearEmbeddingCache, embeddingCacheKey, exportEmbeddingCache, importEmbeddingCache, prepareEmbeddings } from '../embeddings/index.js';
import { createEmbeddingCheckpoint } from '../embeddings/checkpoint.js';
import { deterministicGroups } from './components.js';
import { updateBatchStopTokens } from '../text/normalize.js';
import { runIncrementalHnswClustering } from '../../../smart-hnsw-clustering.js';
import { getArticleId } from '../articles/identity.js';

function compactGroups(groups) {
    for (const group of groups) group.articles = group.articles.map(getArticleId);
    return groups;
}

async function sendGroupBatches(port, result) {
    const abort = new AbortController();
    port.once('close', () => abort.abort());
    for (const key of ['autoMergedClusters', 'ambiguousGroups']) {
        const groups = result[key];
        for (let offset = 0; offset < groups.length; offset += 128) {
            const ack = once(port, 'message', { signal: abort.signal });
            port.postMessage({ key, groups: groups.slice(offset, offset + 128) });
            await ack;
        }
    }
}

export async function runClusterJob(message, send) {
    const articles = Array.isArray(message.articles) ? message.articles : [];
    const existingClusters = Array.isArray(message.existingClusters) ? message.existingClusters : [];
    let diskCount = 0;
    const cacheCheckpoint = message.cachePath ? createEmbeddingCheckpoint({filename:message.cachePath,importEntries:importEmbeddingCache,exportEntries:exportEmbeddingCache}) : null;
    try {
        if (message.cachePath) {
            const keys = new Set(articles.map(embeddingCacheKey));
            try {
                const loaded = await cacheCheckpoint.load(keys);
                diskCount = loaded.entries;
                console.log('[SMART EMBEDDING CACHE]', JSON.stringify({ ...loaded, required: keys.size }));
            } catch (error) {
                if (error.code !== 'ENOENT') console.warn('[SMART WORKER] Could not load the embedding cache:', error.message);
            }
        } else importEmbeddingCache(message.embeddingCache || {});
        updateBatchStopTokens(articles);
        const checkpoint = async () => {
            if (cacheCheckpoint) diskCount = await cacheCheckpoint.save();
        };
        const timing = await prepareEmbeddings(articles, progress => send({ type: 'progress', progress }), checkpoint);
        send({ type: 'embeddingsTiming', timing });
        const grouped = message.mode === 'full-deterministic'
            ? await deterministicGroups(articles, progress => send({ type: 'progress', progress }))
            : await runIncrementalHnswClustering(articles, existingClusters, progress => send({ type: 'progress', progress }));
        await checkpoint();
        const result = {
            autoMergedClusters: message.compactResult ? compactGroups(grouped.autoMergedClusters) : grouped.autoMergedClusters,
            ambiguousGroups: message.compactResult ? compactGroups(grouped.ambiguousGroups) : grouped.ambiguousGroups,
            metrics: grouped.metrics || {},
            embeddingCacheCount: message.cachePath ? diskCount : Object.keys(exportEmbeddingCache()).length,
        };
        if (!message.cachePath) result.updatedEmbeddings = exportEmbeddingCache();
        if (message.resultPort) {
            await sendGroupBatches(message.resultPort, result);
            delete result.autoMergedClusters;
            delete result.ambiguousGroups;
            result.batchedResult = true;
        }
        send({ type: 'result', result });
    } finally {
        message.resultPort?.close();
        if (message.cachePath) {
            // Keep the native model worker alive; release this run's JS graphs.
            clearEmbeddingCache(); updateBatchStopTokens([]);
        }
    }
}

export function installClusterWorker(port) {
    let tail = Promise.resolve();
    const send = message => port.postMessage(message);
    port.on('message', message => {
        if (message?.type !== 'cluster') return;
        tail = tail.then(() => runClusterJob(message, send)).catch(error => {
            send({ type: 'error', error: String(error?.stack || error) });
        });
    });
}
