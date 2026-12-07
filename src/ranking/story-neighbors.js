import { HOURS, dot } from './features.js';
import { NOVELTY_WINDOW_HOURS } from './config.js';

const WINDOW = NOVELTY_WINDOW_HOURS * HOURS;
const NEIGHBORS = 8;

// The original dot product adds components in order using doubles. Unroll the
// E5 case without changing the accumulation order or rounding either threshold.
function similarity(a, b) {
    if (a.length !== 384 || b.length !== 384) return dot(a, b);
    let sum = 0;
    for (let i = 0; i < 384; i += 8) {
        sum += a[i] * b[i];
        sum += a[i + 1] * b[i + 1];
        sum += a[i + 2] * b[i + 2];
        sum += a[i + 3] * b[i + 3];
        sum += a[i + 4] * b[i + 4];
        sum += a[i + 5] * b[i + 5];
        sum += a[i + 6] * b[i + 6];
        sum += a[i + 7] * b[i + 7];
    }
    return sum;
}

function isPredecessor(time, index, otherTime, otherIndex) {
    return time - otherTime <= WINDOW && (otherTime < time || (otherTime === time && otherIndex < index));
}

export function noveltyFromNeighbors(neighbors) {
    const best = neighbors[0]?.[1] || 0;
    let duplicates = 0;
    while (duplicates < 3 && neighbors[duplicates]?.[1] > 0.85) duplicates++;
    return { max_prev_sim: best, nov_sim: 1 - best, n_dups: duplicates };
}

function unchangedRows(entries, previous, byFeed) {
    const before = new Map();
    previous?.entries.forEach(({ cluster }, index) => {
        before.set(cluster.id, before.has(cluster.id) ? -1 : index);
    });
    const oldIndices = new Int32Array(entries.length).fill(-1);
    const newIndices = new Int32Array(previous?.entries.length || 0).fill(-1);
    const seen = new Set();
    for (const { cluster } of entries) {
        if (seen.has(cluster.id)) before.delete(cluster.id);
        seen.add(cluster.id);
    }
    for (const indices of byFeed.values()) {
        let start = 0;
        while (start < indices.length) {
            const time = entries[indices[start]].cluster._t0;
            let end = start, last = -1, reordered = false;
            while (end < indices.length && entries[indices[end]].cluster._t0 === time) {
                const index = indices[end++];
                const cluster = entries[index].cluster;
                const old = before.get(cluster.id);
                if (old >= 0 && sameNoveltyInput(cluster, previous.entries[old].cluster)) {
                    if (old < last) reordered = true;
                    oldIndices[index] = old;
                    last = old;
                }
            }
            // Equal timestamps use the original candidate order to break ties.
            for (let i = start; i < end; i++) {
                const index = indices[i], old = oldIndices[index];
                if (reordered) oldIndices[index] = -1;
                else if (old >= 0) newIndices[old] = index;
            }
            start = end;
        }
    }
    return { oldIndices, newIndices };
}

/** Cache the exact highest positive similarities inside the temporal window. */
export function* indexStoryNeighbors(entries, previous) {
    const byFeed = new Map();
    entries.forEach(({ cluster }, index) => {
        if (!cluster._vec) return;
        if (!byFeed.has(cluster.feed)) byFeed.set(cluster.feed, []);
        byFeed.get(cluster.feed).push(index);
    });
    for (const indices of byFeed.values()) {
        indices.sort((a, b) => entries[a].cluster._t0 - entries[b].cluster._t0);
    }
    const { oldIndices, newIndices } = unchangedRows(entries, previous, byFeed);
    let comparisons = 0;
    for (const indices of byFeed.values()) {
        const changed = indices.filter(index => oldIndices[index] < 0);
        let low = 0;
        let firstChanged = 0, lastChanged = 0;
        for (let i = 0; i < indices.length; i++) {
            const index = indices[i], entry = entries[index], current = entry.cluster;
            while (current._t0 - entries[indices[low]].cluster._t0 > WINDOW) low++;
            while (firstChanged < changed.length && current._t0 - entries[changed[firstChanged]].cluster._t0 > WINDOW) firstChanged++;
            lastChanged = Math.max(lastChanged, firstChanged);
            while (lastChanged < changed.length &&
                isPredecessor(current._t0, index, entries[changed[lastChanged]].cluster._t0, changed[lastChanged])) lastChanged++;
            const old = oldIndices[index];
            const oldNearest = old < 0 ? [] : previous.entries[old].nearest;
            let nearest = oldNearest.filter(([id]) => newIndices[id] >= 0).map(([id, score]) => [newIndices[id], score]);
            // If any of a full shortlist was removed, an uncached predecessor
            // can enter the top eight. Re-scan this window to keep it exact.
            const reuse = old >= 0 && (oldNearest.length < NEIGHBORS || nearest.length === NEIGHBORS);
            if (!reuse) nearest = [];
            const pool = reuse ? changed : indices;
            const first = reuse ? firstChanged : low;
            const last = reuse ? lastChanged : i;
            for (let j = last - 1; j >= first; j--) {
                const other = pool[j];
                const score = similarity(current._vec, entries[other].cluster._vec);
                comparisons++;
                if (score > (nearest.length === NEIGHBORS ? nearest[NEIGHBORS - 1][1] : 0)) {
                    let position = nearest.length;
                    while (position && nearest[position - 1][1] < score) position--;
                    nearest.splice(position, 0, [other, score]);
                    if (nearest.length > NEIGHBORS) nearest.pop();
                }
                if (j % 64 === 0) yield 'compareNoveltyVectors';
            }
            entry.nearest = nearest;
            yield 'finishStoryNovelty';
        }
    }
    return { byFeed, comparisons };
}

export function sameNoveltyInput(a, b) {
    if (a._t0 !== b._t0 || a.feed !== b.feed) return false;
    if (!a._vec || !b._vec) return a._vec === b._vec;
    return a._vec.length === b._vec.length && a._vec.every((value, i) => value === b._vec[i]);
}

/** Reuse exact neighbors when possible. Revisit only rows whose membership can affect their result. */
export function* storyViewNovelty(section, selected, changed, index) {
    const row = selected[index];
    const current = row.cluster;
    if (!current._vec) return noveltyFromNeighbors([]);
    const base = section.entries[index];
    const nearest = base.nearest || [];
    const survivors = row.vectorChanged ? [] : nearest.filter(([id]) => selected[id] && !selected[id].vectorChanged);
    const cutoff = nearest.at(-1)?.[1] || 0;
    const exact = !row.vectorChanged && (nearest.length < NEIGHBORS ||
        (survivors.length && (cutoff <= 0.85 || survivors[2]?.[1] > 0.85)));
    let best = survivors[0]?.[1] || 0;
    let duplicates = noveltyFromNeighbors(survivors).n_dups;
    const consider = other => {
        const cluster = selected[other]?.cluster;
        if (!cluster?._vec || cluster.feed !== current.feed ||
            !isPredecessor(current._t0, index, cluster._t0, other)) return;
        const score = similarity(current._vec, cluster._vec);
        if (score > best) best = score;
        if (score > 0.85 && duplicates < 3) duplicates++;
    };
    if (!exact) {
        best = duplicates = 0;
        const indices = section.byFeed.get(current.feed) || [];
        // The persisted order permits binary search by time. Modified vectors
        // are considered separately because their first-report time may move.
        let left = 0, right = indices.length;
        while (left < right) {
            const mid = (left + right) >>> 1;
            if (section.entries[indices[mid]].cluster._t0 < current._t0 - WINDOW) left = mid + 1;
            else right = mid;
        }
        for (let j = left; j < indices.length; j++) {
            const other = indices[j];
            if (section.entries[other].cluster._t0 > current._t0) break;
            if (!selected[other]?.vectorChanged) consider(other);
            if (j % 64 === 0) yield 'compareFilteredNoveltyVectors';
        }
    }
    for (const other of changed) {
        consider(other);
        yield 'compareChangedStoryVector';
    }
    return { max_prev_sim: best, nov_sim: 1 - best, n_dups: duplicates };
}
