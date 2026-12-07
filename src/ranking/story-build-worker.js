import { parentPort, workerData } from 'node:worker_threads';
import { createVectorStore } from './vector-store.js';
import { prepareStorySections, readStorySource, writeRankingFile } from './story-snapshot.js';
import { readRankingFile, storyRankingAged } from './story-ranking-file.js';

const { filename, rankingFile, temporary, mode, now, maxAge, vectorFile } = workerData;
let source, prior;
try {
    source = readStorySource(filename);
    prior = readRankingFile(rankingFile, mode);
    const metadata = prior?.metadata;
    let reusable = metadata?.version === source.version && !storyRankingAged(now, metadata.now, maxAge) &&
        metadata.digests.every((digest, i) => digest === source.digests[i]);
    if (reusable) {
        try { prior.check(); }
        catch {
            prior.close();
            prior = null;
            reusable = false;
        }
    }
    if (reusable) {
        parentPort.postMessage({ metadata, reused: true });
    } else {
        let clusters = source.readArticles('smartClusters');
        let raw = source.readArticles('smartRawArticles');
        source.close();
        const input = source;
        source = null;
        const started = performance.now();
        const vectors = createVectorStore({ file: vectorFile });
        const prepared = await prepareStorySections(clusters, raw, now, mode, vectors);
        clusters = raw = null;
        const inputMs = performance.now() - started;
        let result;
        try {
            result = await writeRankingFile(rankingFile, temporary, input, prepared, now, mode, prior);
        } catch (error) {
            if (error.code !== 'STORIES_RANKING_READ') throw error;
            prior.close();
            prior = null;
            result = await writeRankingFile(rankingFile, temporary, input, prepared, now, mode);
        }
        parentPort.postMessage({ metadata: result, inputMs, scoringAndWriteMs: performance.now() - started - inputMs });
    }
} catch (error) {
    parentPort.postMessage({ error: error.message });
} finally {
    source?.close();
    prior?.close();
}
