import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdir, stat, appendFile, rename, open } from 'node:fs/promises';
import path from 'node:path';
import { isPublisherVerification } from '../articles/publisher-verification.js';
import { articleTraceMatchKey, normalizeTraceUrl, redactTraceText, unpagedTraceUrl } from './article-url.js';

export const TRACE_FILE = 'article-traces.jsonl';
export const BACKGROUND_TRACE_FILE = 'article-traces-background.jsonl';
export const STATE_FILE = 'article-state.json';
const MAX_EVENTS = 128;
const storage = new AsyncLocalStorage();
let backgroundTracer;

export function createTraceWriter(file, { maxBytes = 10 * 1024 * 1024, maxPending = 128 } = {}) {
    let size;
    let pending = [];
    let scheduled;

    async function append(record) {
        const line = JSON.stringify(record) + '\n';
        const bytes = Buffer.byteLength(line);
        if (bytes > maxBytes) return;
        if (size === undefined) {
            await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
            size = await stat(file).then(info => info.size, error => {
                if (error.code !== 'ENOENT') throw error;
                return 0;
            });
            if (size) {
                const handle = await open(file, 'r');
                try {
                    const tail = Buffer.alloc(1);
                    await handle.read(tail, 0, 1, size - 1);
                    if (tail[0] !== 10 && size < maxBytes) {
                        await appendFile(file, '\n');
                        size++;
                    }
                } finally { await handle.close(); }
            }
        }
        if (size + bytes > maxBytes) {
            await rename(file, file + '.1');
            size = 0;
        }
        await appendFile(file, line, { mode: 0o600 });
        size += bytes;
        return true;
    }

    async function drain() {
        try {
            while (pending.length) {
                const batch = pending;
                pending = [];
                for (const { record, onPersisted } of batch) {
                    let saved;
                    try { saved = await append(record); }
                    catch { size = undefined; }
                    if (saved) {
                        try { onPersisted?.(); } catch {}
                    }
                }
            }
        } finally { scheduled = undefined; }
    }

    return {
        write(record, onPersisted) {
            if (pending.length >= maxPending && record.userInitiated !== true) return;
            pending.push({ record, onPersisted });
            scheduled ||= storage.exit(() => new Promise(resolve => setImmediate(resolve))
                .then(drain));
        },
        flush: () => scheduled
    };
}

function safeDetails(details) {
    const cleaned = {};
    // Only explicitly named diagnostic fields can reach disk.
    for (const key of ['lane', 'source', 'strategy', 'queue', 'origin', 'outcome', 'code', 'parentTraceId', 'foregroundTraceId',
        'joinedTraceId', 'status', 'challenge', 'retryAt', 'ahead', 'active', 'backgroundAhead',
        'priority', 'bytes', 'winner', 'totalMs', 'userInitiated', 'droppedEvents', 'disposition', 'reason',
        'firstContentMs', 'renderMs', 'downloadMs', 'clientTotalMs',
        'action', 'dbLane', 'waitMs', 'runMs', 'depthAtEnqueue', 'holderAction', 'holderElapsedMs', 'holderKey']) {
        const value = details[key];
        if (typeof value === 'boolean' || Number.isFinite(value)) cleaned[key] = value;
        else if (typeof value === 'string') cleaned[key] = redactTraceText(value);
    }
    if (details.error) cleaned.error = redactTraceText(details.error);
    const finalUrl = normalizeTraceUrl(details.finalUrl);
    if (finalUrl) cleaned.finalUrl = finalUrl;
    return cleaned;
}

export function traceError(error) {
    const message = String(error?.message || error || '').split(' | ', 1)[0];
    return {
        outcome: 'error', error: message, code: error?.code,
        status: error?.status || Number(message.match(/\bHTTP\s+(\d{3})\b/i)?.[1]) || undefined,
        challenge: error?.code !== 'SOURCE_COOLDOWN' && isPublisherVerification(error)
    };
}

export function currentArticleTrace() {
    return storage.getStore()?.trace;
}

export function bindArticleTrace(task) {
    const context = storage.getStore();
    return (...args) => storage.run(context, task, ...args);
}

export function withoutArticleTrace(task) {
    return storage.exit(task);
}

export function traceEvent(name, details) {
    currentArticleTrace()?.event(name, details);
}

export function startArticleSpan(name, details) {
    return currentArticleTrace()?.span(name, details);
}

export function observeArticleWork(name, details, task) {
    const span = startArticleSpan(name, details);
    if (!span) return task();
    const context = storage.getStore();
    const strategy = name === 'strategy';
    const observation = strategy ? {} : context.observation;
    const end = details => span(strategy
        ? { challenge: false, ...details, status: details.status ?? observation.status }
        : details);
    const failed = error => {
        end(traceError(error));
        throw error;
    };
    try {
        const result = strategy ? storage.run({ ...context, observation }, task) : task();
        if (result?.then) return result.then(value => { end({ outcome: 'ok' }); return value; }, failed);
        end({ outcome: 'ok' });
        return result;
    } catch (error) { return failed(error); }
}

export function traceHttpStatus(status) {
    const observation = storage.getStore()?.observation;
    if (observation && status >= 100 && status <= 599) observation.status = status;
}

export function setBackgroundArticleTracer(tracer) {
    backgroundTracer = tracer;
}

export function traceBackgroundArticle(url, { lane, source }, task) {
    const parent = currentArticleTrace();
    const tracer = parent?.owner || backgroundTracer;
    let trace;
    try {
        trace = tracer?.start(url, { lane, source, priority: Number(lane.slice(1)), userInitiated: false, parentTraceId: parent?.id }, parent);
    } catch {}
    if (!trace) return task();
    return trace.run(async () => {
        let result;
        try {
            result = await task();
        } catch (error) {
            let details = { outcome: 'error' };
            try { details = traceError(error); } catch {}
            try { trace.finish(details); } catch {}
            throw error;
        }
        let details = { outcome: 'skipped' };
        try {
            trace.alias(result?.url);
            details = {
                outcome: result?.traceOutcome || (!result || result.error || result.failed || result.ok === false ||
                    result.liveRefreshFailed ? 'error' : 'ok'),
                winner: result?.fetchStrategy || trace.lastCacheWriter,
                bytes: typeof result?.content === 'string' ? Buffer.byteLength(result.content) : undefined,
                ...(result?.error && traceError(result.error)),
                ...(result?.challenge === true && { challenge: true })
            };
        } catch {}
        try { trace.finish(details); } catch {}
        return result;
    });
}

export function createArticleTracer(directory, {
    writer = createTraceWriter(path.join(directory, TRACE_FILE)),
    backgroundWriter = createTraceWriter(path.join(directory, BACKGROUND_TRACE_FILE)),
    backgroundSlowMs = Number(process.env.RSS_ARTICLE_TRACE_BACKGROUND_SLOW_MS || 5000),
    log = console.info
} = {}) {
    const slowMs = Number.isFinite(backgroundSlowMs) && backgroundSlowMs >= 0 ? backgroundSlowMs : 5000;
    const active = new Map();
    const owner = {
        start(value, details, parent) {
            const url = normalizeTraceUrl(value);
            if (!url) return null;
            const id = randomUUID(), startedAt = Date.now(), start = performance.now();
            const userInitiated = details.userInitiated ?? details.lane === 'p0';
            let events = [];
            const aliases = new Set();
            const baseUrl = unpagedTraceUrl(url);
            if (baseUrl !== url) aliases.add(baseUrl);
            let finished = false, droppedEvents = 0;
            let deferredWork = 0, finalize;
            let foregroundTraceId;
            const elapsed = () => Math.round(performance.now() - start);
            function publish(details, responseMs) {
                finished = true;
                active.delete(id);
                const totalMs = elapsed();
                if (!userInitiated && parent?.userInitiated &&
                    [url, ...aliases].some(value => parent.matches(articleTraceMatchKey(value)))) {
                    trace.linkForeground(parent.id);
                }
                if (!userInitiated && (details.outcome === 'skipped' ||
                    !(totalMs >= slowMs || details.outcome === 'error' || details.outcome === 'aborted' ||
                        details.challenge || events.some(event => event.challenge ||
                            (event.name === 'cache.write' && event.outcome === 'error')) || foregroundTraceId))) {
                    events = [];
                    return;
                }
                for (const event of events) {
                    if (event.disposition === 'in progress') {
                        event.durationMs = totalMs - event.atMs;
                        event.disposition = 'incomplete';
                    }
                }
                const response = safeDetails({ ...details, totalMs: responseMs, ...(droppedEvents && { droppedEvents }) });
                const slowest = events.reduce((a, b) => (b.durationMs || 0) > (a?.durationMs || 0) ? b : a, null);
                const target = userInitiated ? writer : backgroundWriter;
                target.write({ type: 'article', id, url, aliases: [...aliases], startedAt,
                    ...safeDetails({ ...detailsAtStart, userInitiated, foregroundTraceId }), events, response }, () => {
                    const deferred = totalMs > responseMs ? ` trace=${totalMs}ms` : '';
                    log(`[ARTICLE TRACE] ${id} ${url} total=${responseMs}ms${deferred} winner=${response.winner || '-'} slowest=${slowest ? `${slowest.name}:${slowest.durationMs}ms` : '-'}`);
                });
                events = [];
            }
            const trace = {
                id, owner, userInitiated,
                run: task => storage.run({ trace }, task),
                matches: key => articleTraceMatchKey(url) === key ||
                    [...aliases].some(alias => articleTraceMatchKey(alias) === key),
                linkForeground(id) { foregroundTraceId ||= id; },
                alias(value) {
                    const alias = normalizeTraceUrl(value);
                    if (!alias) return;
                    for (const candidate of [alias, unpagedTraceUrl(alias)]) {
                        if (candidate !== url && aliases.size < 8) aliases.add(candidate);
                    }
                },
                event(name, details) {
                    if (finished) return;
                    const joined = active.get(details?.joinedTraceId);
                    if (joined && userInitiated !== joined.userInitiated) {
                        if (userInitiated) joined.linkForeground(id);
                        else trace.linkForeground(joined.id);
                    }
                    if (events.length >= MAX_EVENTS) { droppedEvents++; return; }
                    const event = { name, atMs: elapsed(), ...safeDetails(details || {}) };
                    events.push(event);
                    return event;
                },
                span(name, details) {
                    const event = trace.event(name, details);
                    if (!event) return undefined;
                    event.disposition = 'in progress';
                    return end => {
                        if (finished || event.disposition !== 'in progress') return;
                        delete event.disposition;
                        Object.assign(event, safeDetails(end || {}), { durationMs: elapsed() - event.atMs });
                    };
                },
                deferFinishUntil(work) {
                    if (finished) return;
                    deferredWork++;
                    const settled = () => {
                        deferredWork--;
                        if (!deferredWork) finalize?.();
                    };
                    work.then(settled, settled);
                },
                finish(details) {
                    if (finalize) return;
                    const responseMs = elapsed();
                    finalize = () => publish(details, responseMs);
                    if (!deferredWork) finalize();
                }
            };
            const detailsAtStart = details;
            trace.event('request', details);
            active.set(id, trace);
            return trace;
        },
        timing({ url: value, id, ...details }) {
            const url = normalizeTraceUrl(value);
            if (!url) return false;
            writer.write({ type: 'client', id, url, startedAt: Date.now(), ...safeDetails(details) });
            return true;
        }
    };
    return owner;
}
