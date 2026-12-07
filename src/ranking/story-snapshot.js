import { DatabaseSync } from 'node:sqlite';
import { serialize } from 'node:v8';
import { mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createRepository } from '../database/sqlite/repository.js';
import { syncDirectory } from '../database/sqlite/files.js';
import { createYielder, runSynchronously, runYielding } from '../utils/yield-budget.js';
import { storyMembers } from '../articles/story-ranking.js';
import { vectorWaitMs } from './config.js';
import { collectStoryCandidates, storyDestinations } from './story-candidates.js';
import { allStorySections, buildStorySection, filterStorySection, persistedStoryView, rankedStoryCard } from './story-section.js';
import { storyFilterKey, storyFilterOptions } from './story-views.js';

import { STORY_RANKING_FORMAT } from './story-ranking-file.js';
const SOURCE_KEYS = ['smartClusters', 'smartRawArticles', 'smartClusterVersion'];

export function readStorySource(filename) {
    const db = new DatabaseSync(filename, { readOnly: true });
    try {
        const repository = createRepository(db, { trackInput: false });
        db.exec('BEGIN');
        const descriptors = SOURCE_KEYS.map(key => repository.info(key));
        const revisions = descriptors.map(info => info?.revision ?? null);
        const digests = descriptors.map(info => info?.digest ?? null);
        const version = repository.read('smartClusterVersion') || '';
        const list = key => {
            const raw = repository.read(key);
            return (typeof raw === 'string' ? JSON.parse(raw) : raw) || [];
        };
        return {
            revisions, digests, version,
            filters: { hidden: list('hiddenStates'), keywords: list('blockedArticleKeywords'), read: list('readStates') },
            readArticles: key => Array.from(repository.entries(key), ({ value }) => value),
            close: () => db.close()
        };
    } catch (error) {
        db.close();
        throw error;
    }
}

export async function prepareStorySections(clusters, raw, now, mode, vectors, signal) {
    const run = signal ? steps => {
        signal.throwIfAborted();
        const yielder = createYielder();
        return runYielding(steps, { maybeYield(label) {
            signal.throwIfAborted();
            return yielder.maybeYield(label);
        } });
    } : runSynchronously;
    const candidates = await run(collectStoryCandidates(clusters, raw));
    const { all, byDestination } = await run(storyDestinations(candidates));
    const allSections = allStorySections(all, byDestination, mode);
    let vectorOf = () => null;
    if (mode !== 'legacy') {
        const members = function* () { for (const article of all) yield* storyMembers(article); };
        let timer, interrupt;
        try {
            const warmed = await Promise.race([
                Promise.resolve().then(() => vectors.warmAsync ? vectors.warmAsync(members()) : vectors.warm?.([...members()]))
                    .then(() => true, () => false),
                new Promise(resolve => {
                    interrupt = () => resolve(false);
                    signal?.addEventListener('abort', interrupt, { once: true });
                    timer = setTimeout(interrupt, vectorWaitMs(signal ? 3000 : 60000));
                })
            ]);
            signal?.throwIfAborted();
            if (warmed) vectorOf = article => vectors.get(article);
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', interrupt);
        }
    }
    return {
        allSections,
        destinations: byDestination.keys(),
        build: (destination, prior) => run(buildStorySection(byDestination.get(destination), destination, now, vectorOf, mode, prior)),
    };
}

export async function sweepRankingTemps(filename) {
    const directory = dirname(filename);
    const prefix = `${basename(filename)}.tmp-`;
    const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return [];
    });
    for (const entry of entries) {
        if (entry.isFile() && entry.name.startsWith(prefix)) await rm(join(directory, entry.name), { force: true });
    }
}

export async function writeRankingFile(filename, temporary, source, prepared, now, mode, prior) {
    const directory = dirname(filename);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    let db;
    let comparisons = 0;
    try {
        await (await open(temporary, 'wx', 0o600)).close();
        db = new DatabaseSync(temporary);
        db.exec(`
            PRAGMA page_size = 16384;
            PRAGMA journal_mode = OFF;
            CREATE TABLE metadata(value TEXT);
            CREATE TABLE sections(destination TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID;
            CREATE TABLE cards(destination TEXT, position INTEGER, value TEXT, PRIMARY KEY (destination, position)) WITHOUT ROWID;
            CREATE TABLE ready_views(destination TEXT, filter_key TEXT, value BLOB, PRIMARY KEY (destination, filter_key)) WITHOUT ROWID;
            BEGIN;
        `);
        const save = db.prepare('INSERT INTO sections VALUES (?, ?)');
        const saveCard = db.prepare('INSERT INTO cards VALUES (?, ?, ?)');
        const saveView = db.prepare('INSERT INTO ready_views VALUES (?, ?, ?)');
        const { hidden, keywords, read } = source.filters;
        const filters = new Map();
        for (const args of [[[], [], []], [hidden, keywords, []], [hidden, keywords, read]]) {
            filters.set(storyFilterKey(...args), storyFilterOptions(...args));
        }
        for (const destination of prepared.destinations) {
            const section = await prepared.build(destination, prior?.load(destination)?.section);
            comparisons += section.comparisons;
            for (const [key, state] of filters) {
                const view = runSynchronously(filterStorySection(section, state));
                saveView.run(destination, key, serialize(persistedStoryView(view)));
            }
            // Store card data separately so a ready view reads just its page.
            section.entries.forEach((entry, position) => {
                saveCard.run(destination, position, JSON.stringify(rankedStoryCard(entry)));
                delete entry.article;
            });
            save.run(destination, serialize(section));
        }
        const metadata = { format: STORY_RANKING_FORMAT, version: source.version, revisions: source.revisions, digests: source.digests, now, mode,
            allSections: prepared.allSections, comparisons };
        db.prepare('INSERT INTO metadata VALUES (?)').run(JSON.stringify(metadata));
        db.exec('COMMIT');
        db.close();
        db = null;
        const handle = await open(temporary, 'r');
        try { await handle.sync(); }
        finally { await handle.close(); }
        await syncDirectory(directory);
        await rename(temporary, filename);
        await syncDirectory(directory);
        return metadata;
    } finally {
        db?.close();
        await rm(temporary, { force: true });
    }
}
