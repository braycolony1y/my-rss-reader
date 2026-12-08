import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { deserialize } from 'node:v8';
import { HOT_FLOOR, LABEL_THRESHOLDS, ROUTINE_DAMPER } from './config.js';
import { EMBEDDING_CACHE_VERSION, EMBEDDING_MODEL } from '../smart/embeddings/config.js';
import { markUnavailableSmartSources } from './story-views.js';

// Bump for persisted layout or scoring changes, including lexicon and routine rules.
const SCORING_VERSION = 5; // Sections and ready views store keyword comparison results.
const modelDigest = createHash('sha256')
    .update(readFileSync(new URL('./model.json', import.meta.url)))
    .update(readFileSync(new URL('./centroids.json', import.meta.url)))
    .digest('hex');

export const STORY_RANKING_FORMAT = JSON.stringify([
    SCORING_VERSION, modelDigest, HOT_FLOOR, LABEL_THRESHOLDS, ROUTINE_DAMPER,
    EMBEDDING_CACHE_VERSION, EMBEDDING_MODEL, process.env.RANKING_VECTORS || ''
]);

export function storyRankingMaxStaleMs() {
    const value = Number(process.env.SMART_RANKING_MAX_STALE_MS || 10 * 60000);
    return Number.isFinite(value) && value >= 0 ? value : 10 * 60000;
}

export function storyRankingAged(now, computedAt, maxAge = storyRankingMaxStaleMs()) {
    return !Number.isFinite(computedAt) || now - computedAt > maxAge;
}

export function rankingIdentity(stats) { return `${stats.dev}:${stats.ino}`; }

export function readRankingFile(filename, mode, onInvalid) {
    let db, identity;
    try {
        identity = rankingIdentity(statSync(filename));
        db = new DatabaseSync(filename, { readOnly: true });
        const metadata = JSON.parse(db.prepare('SELECT value FROM metadata').get().value);
        if (metadata.format !== STORY_RANKING_FORMAT || metadata.mode !== mode) {
            db.close();
            return null;
        }
        if (!Number.isFinite(metadata.now) || typeof metadata.version !== 'string' ||
            !Array.isArray(metadata.allSections) || !Array.isArray(metadata.revisions) || !Array.isArray(metadata.digests)) {
            throw Error('Invalid Stories ranking metadata');
        }
        const load = db.prepare('SELECT value FROM sections WHERE destination = ?');
        const article = db.prepare('SELECT value FROM cards WHERE destination = ? AND position = ?');
        const readyView = db.prepare('SELECT value FROM ready_views WHERE destination = ? AND filter_key = ?');
        const base = { metadata, identity, close: () => db.close() };
        function read(operation) {
            try { return operation(); }
            catch (cause) {
                throw Object.assign(Error('Could not read Stories ranking', { cause }), {
                    code: 'STORIES_RANKING_READ', base
                });
            }
        }
        const card = (destination, position) => read(() => JSON.parse(article.get(destination, position).value));
        return Object.assign(base, {
            check: () => read(() => {
                const result = db.prepare('PRAGMA quick_check(1)').get();
                if (result?.quick_check !== 'ok') throw Error(result?.quick_check || 'Missing integrity result');
            }),
            load: destination => read(() => {
                const row = load.get(destination);
                if (!row) return null;
                const section = deserialize(row.value);
                if (!Array.isArray(section?.entries) || !(section.byFeed instanceof Map)) throw Error('Invalid Stories section');
                section.loadArticle = position => card(destination, position);
                return { section, bytes: row.value.length };
            }),
            loadView: (destination, key) => read(() => {
                const row = readyView.get(destination, key);
                if (!row) return null;
                const { order, updates } = deserialize(row.value);
                if (!(order instanceof Int32Array) || !(updates instanceof Map)) throw Error('Invalid Stories view');
                return { order, page: (start, limit, unavailable) => read(() => Array.from(order.subarray(start, start + limit), index => {
                    const update = updates.get(index);
                    return { ...markUnavailableSmartSources(update?.article || card(destination, index), unavailable), ...update?.fields };
                })) };
            })
        });
    } catch {
        try { db?.close(); } catch { /* Unusable database. */ }
        if (identity) onInvalid?.(identity);
        return null;
    }
}
