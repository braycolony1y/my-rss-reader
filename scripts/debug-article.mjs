#!/usr/bin/env node
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { articleTraceMatchKey, normalizeTraceUrl, parseReaderArticleUrl, redactTraceText, vozTraceThreadId } from '../src/diagnostics/article-url.js';
import { BACKGROUND_TRACE_FILE, STATE_FILE, TRACE_FILE } from '../src/diagnostics/article-trace.js';
import { sourceFetchPolicyIdentity } from '../src/smart/sources/fetch-identity.js';
import { getVozThreadPageNumber } from '../src/voz-thread-state.js';

const exec = promisify(execFile);
const DEFAULT_DIRECTORY = fileURLToPath(new URL('../database_state/diagnostics/', import.meta.url));
const GAP_MS = 250;
const JOURNAL_LIMIT = 40;
const JOURNAL_SCAN_LINES = 2_000;
const JOURNAL_MAX_BYTES = 2 * 1024 * 1024;
const JOURNAL_CONTEXT_MS = 30_000;
const JOURNAL_NOISE = /^(?:\[CACHE TICK\]|\[OPENCLI LEASE\]\s+Pinned\/heartbeat\b)/i;
const JOURNAL_HOST_CONTEXT = /\[(?:FETCH LANE|OPENCLI FETCH|SOURCE COOLDOWN)\]|\b(?:cooldown|paused|verification|challenge|403|429)\b/i;
const JOURNAL_DB_QUEUE = /^\[DB QUEUE SLOW\] /;

function duration(ms) {
    return ms >= 1000 ? `${Number((ms / 1000).toFixed(2))}s` : `${Math.round(ms)}ms`;
}

export function parseArguments(args, now = Date.now()) {
    let input, json = false, since = '24h', verbose = false, limit = JOURNAL_LIMIT;
    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === '--json') json = true;
        else if (arg === '--verbose') verbose = true;
        else if (arg === '--limit') {
            const value = args[++index];
            limit = Number(value);
            if (!/^\d+$/.test(value || '') || !Number.isSafeInteger(limit) || limit < 1) {
                throw new Error('Use a positive integer for --limit.');
            }
        } else if (arg === '--since') since = args[++index];
        else if (arg.startsWith('-') || input) throw new Error('Expected one URL and optional --since, --limit, --verbose, and --json flags.');
        else input = arg;
    }
    const url = parseReaderArticleUrl(input);
    if (!url) throw new Error('Provide an HTTP(S) article URL or a reader URL with ?article= in its hash.');
    const match = /^(\d+)([smhd])$/i.exec(since || '');
    const units = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
    const interval = match && Number(match[1]) * units[match[2].toLowerCase()];
    if (!interval || !Number.isSafeInteger(interval) || interval > now) throw new Error('Use a positive --since duration such as 30m, 24h, or 7d.');
    return { url, json, since, cutoff: now - interval, limit, verbose };
}

export async function readArticleTraces(directory, url, cutoff) {
    const traces = [], clients = [];
    const matchKey = articleTraceMatchKey(url);
    const matches = value => articleTraceMatchKey(value) === matchKey;
    for (const filename of [TRACE_FILE + '.1', TRACE_FILE, BACKGROUND_TRACE_FILE + '.1', BACKGROUND_TRACE_FILE]) {
        const input = createReadStream(path.join(directory, filename), { encoding: 'utf8' });
        const lines = createInterface({ input, crlfDelay: Infinity });
        try {
            for await (const line of lines) {
                let record;
                try { record = JSON.parse(line); } catch { continue; }
                if (!record || !Number.isFinite(record.startedAt) || record.startedAt + (record.response?.totalMs || 0) < cutoff) continue;
                if (record.type === 'article' && Array.isArray(record.events) && record.response &&
                    (matches(record.url) || record.aliases?.some(matches))) traces.push(record);
                else if (record.type === 'client') clients.push(record);
            }
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
    }
    const unique = [...new Map(traces.map(trace => [trace.id, trace])).values()].sort((a, b) => b.startedAt - a.startedAt);
    const ids = new Set(unique.map(trace => trace.id));
    const matchingClients = clients.filter(client => matches(client.url) || ids.has(client.id));
    const byId = new Map(matchingClients.filter(client => ids.has(client.id)).map(client => [client.id, client]));
    return { traces: unique.map(trace => ({ ...trace, client: byId.get(trace.id) })),
        clientOnly: matchingClients.filter(client => !ids.has(client.id)).sort((a, b) => b.startedAt - a.startedAt) };
}

function dbQueueHolder(event) {
    const elapsed = Number.isFinite(event.holderElapsedMs) ? ` (already running ${duration(event.holderElapsedMs)} at enqueue)` : '';
    const key = event.holderKey ? ` [${event.holderKey}]` : '';
    return event.holderAction ? ` behind ${event.holderAction}${key}${elapsed}` : '';
}

function timedEvent(event) {
    if (event.name !== 'db.queue') return event;
    // The trace records completion. Place the wait on the timeline before the job ran.
    const atMs = Math.max(0, event.atMs - event.waitMs - event.runMs);
    return { ...event, atMs, durationMs: event.waitMs };
}

function eventText(event) {
    if (event.name === 'db.queue') {
        return `SQLite queue${event.dbLane ? ` (${event.dbLane})` : ''} · ${event.action}${dbQueueHolder(event)} · ${event.depthAtEnqueue} ahead at enqueue · ran ${duration(event.runMs)}`;
    }
    const name = {
        'queue.wait': `${event.queue} queue`, 'browser.queue.join': 'joined shared browser fetch',
        'request.join': 'joined existing article request', 'transport.join': 'joined active HTTP fetch',
        'browser.readiness': 'shared tab readiness', 'browser.verification': 'browser verification wait',
        'browser.profile-http': 'OpenCLI profile HTTP', 'browser.page-fetch': 'OpenCLI browser page',
        'browser.exact-reader': 'OpenCLI exact-page reader', 'cache.lookup': 'cache lookup',
        'cache.archive': 'Board Cache lookup', 'cache.write': 'cache write', 'snapshot.check': 'deleted-source snapshot check',
        'strategy.rejected': 'strategy rejected'
    }[event.name] || event.name;
    return [name, event.strategy, event.lane, event.origin && new URL(event.origin, 'http://invalid').host,
        event.outcome, event.disposition, event.status && `HTTP ${event.status}`, event.challenge && 'challenge',
        event.reason, event.retryAt && `until ${new Date(event.retryAt).toISOString()}`,
        Number.isFinite(event.ahead) && `${event.ahead} queued ahead, ${event.active ?? 0} active at enqueue`,
        event.joinedTraceId && `trace ${event.joinedTraceId}`, event.error].filter(Boolean).join(' · ');
}

export function articleTimeline(trace) {
    const points = [];
    for (const recorded of trace.events) {
        const event = timedEvent(recorded);
        if (event.durationMs == null) points.push({ at: event.atMs, text: eventText(event) });
        else {
            const start = event.name === 'db.queue' ? `SQLite queue${event.dbLane ? ` (${event.dbLane})` : ''} · ${event.action}`
                : eventText({ ...event, outcome: undefined, error: undefined, status: undefined });
            points.push({ at: event.atMs, text: `start ${start}`, change: 1 });
            points.push({ at: event.atMs + event.durationMs, text: `${event.disposition === 'incomplete' ? 'interrupted' : 'end'} ${eventText(event)} (${duration(event.durationMs)})`, change: -1 });
        }
    }
    const { status, outcome, winner, bytes, totalMs, error } = trace.response;
    points.push({ at: totalMs, text: ['response', status && `HTTP ${status}`, outcome, winner && `winner ${winner}`,
        Number.isFinite(bytes) && `${bytes} B`, error].filter(Boolean).join(' · ') });
    points.sort((a, b) => a.at - b.at || (b.change || 0) - (a.change || 0));
    let previous = 0, active = 0;
    return points.map(point => {
        const gap = !active && point.at - previous >= GAP_MS ? point.at - previous : undefined;
        previous = point.at;
        active += point.change || 0;
        return { ...point, gap };
    });
}

export function articleVerdict(trace) {
    const { response, client } = trace;
    const events = trace.events.filter(event => event.atMs + (event.durationMs || 0) <= response.totalMs);
    const paused = events.find(event => event.name === 'cooldown' && event.outcome === 'paused');
    if (paused) return `Cooldown paused background fetching for ${paused.source} until ${new Date(paused.retryAt).toISOString()}.`;
    const ranked = events.filter(event => event.durationMs > 0).sort((a, b) => b.durationMs - a.durationMs);
    const longest = ranked[0];
    const nested = longest?.name === 'strategy' && ranked.find(event =>
        event.name !== 'strategy' && event.atMs >= longest.atMs &&
        event.atMs + event.durationMs <= longest.atMs + longest.durationMs &&
        event.durationMs >= longest.durationMs * 0.5);
    const dbWaitEvent = events.filter(event => event.name === 'db.queue').sort((a, b) => b.waitMs - a.waitMs)[0];
    const dbWait = dbWaitEvent && timedEvent(dbWaitEvent);
    // An enclosing span includes the queue wait. Allow for millisecond rounding at its boundaries.
    const dbDominates = dbWait?.durationMs >= GAP_MS && ranked.every(event => event.durationMs <= dbWait.durationMs ||
        (event.durationMs <= dbWait.durationMs * 2 && event.atMs <= dbWait.atMs + 2 &&
            event.atMs + event.durationMs >= dbWait.atMs + dbWait.durationMs - 2));
    const dominant = dbDominates ? dbWait : nested || longest;
    const gap = Math.max(0, ...articleTimeline(trace).filter(point => point.at <= response.totalMs).map(point => point.gap || 0));
    const extraClient = (client?.renderMs ?? 0) - response.totalMs;
    if (extraClient > Math.max(1000, dominant?.durationMs ?? 0, gap)) {
        return `The browser reached a render frame ${duration(extraClient)} after the measured server time ended. Transit and client work are included.`;
    }
    if (gap > Math.max(500, dominant?.durationMs ?? 0)) return `${duration(gap)} elapsed outside recorded spans.`;
    if (dbDominates) return `Waited ${duration(dbWait.durationMs)} in the SQLite queue${dbQueueHolder(dbWait)}.`;
    const challenge = ranked.find(event => event.name === 'browser.verification' && event.challenge)
        || ranked.find(event => /^browser\./.test(event.name) && event.name !== 'browser.profile-http' && event.challenge)
        || events.find(event => event.name === 'browser.verification' && event.challenge);
    if (dominant?.name === 'queue.wait' && dominant.durationMs >= GAP_MS) {
        const host = dominant.origin && new URL(dominant.origin, 'http://invalid').host;
        const ahead = dominant.ahead ? ` behind ${dominant.ahead} queued ${dominant.backgroundAhead === dominant.ahead ? 'background ' : ''}${dominant.ahead === 1 ? 'job' : 'jobs'}` : '';
        const active = dominant.active ? ` (${dominant.active} active at enqueue)` : '';
        return `Waited ${duration(dominant.durationMs)} in the ${host ? host + ' ' : ''}${dominant.queue} queue${ahead}${active}.`;
    }
    if (challenge && (response.outcome === 'error' || response.winner === 'stale-cache' ||
        dominant?.name.startsWith('browser.') || challenge.durationMs >= GAP_MS)) {
        return `Publisher verification on the ${challenge.strategy === 'opencli' ? 'OpenCLI exact page' : 'OpenCLI fetch page'}${challenge.durationMs ? ` took ${duration(challenge.durationMs)}` : ' interrupted loading'}.`;
    }
    const attempts = events.filter(event => event.name === 'strategy').sort((a, b) => a.atMs - b.atMs);
    if (attempts.length > 1 && (response.outcome === 'error' || response.totalMs >= GAP_MS)) {
        const sequence = attempts.map(event => `${event.strategy}${event.status ? ` HTTP ${event.status}` : ''} ${duration(event.durationMs)}`).join(' → ');
        return `${sequence}${response.winner ? ` · winner ${response.winner}` : ''}.`;
    }
    if (response.outcome === 'error') {
        const failure = [...events].reverse().find(event => event.error);
        return failure ? `Failed in ${eventText(failure)}.` : response.error || 'The article request failed.';
    }
    if (response.outcome === 'aborted') return 'The HTTP connection closed before the response completed.';
    if (dominant?.durationMs >= GAP_MS) return `${eventText(dominant)} took ${duration(dominant.durationMs)}.`;
    return `${response.winner || response.outcome} in ${duration(response.totalMs)}.`;
}

function clientText(client) {
    return ['browser', client.outcome,
        client.downloadMs != null && `body ready +${duration(client.downloadMs)}`,
        client.firstContentMs != null && `first DOM content +${duration(client.firstContentMs)}`,
        client.renderMs != null ? `render frame +${duration(client.renderMs)}`
            : client.clientTotalMs != null && `observed +${duration(client.clientTotalMs)}`].filter(Boolean).join(' · ');
}

function stateFor(state, url) {
    const { hostname } = new URL(url);
    const matchHost = items => Object.fromEntries(Object.entries(items || {}).filter(([origin]) => {
        try { return new URL(origin).hostname === hostname; } catch { return false; }
    }));
    const cooldown = state.cooldowns?.[sourceFetchPolicyIdentity(url)];
    return { at: state.at, pid: state.pid, queues: matchHost(state.queues), browser: matchHost(state.browser),
        cooldown: cooldown?.until > Date.now() ? cooldown : null,
        foreground: state.foreground, browserBudget: state.browserBudget };
}

async function readCurrentState(directory, urls) {
    try {
        const state = JSON.parse(await readFile(path.join(directory, STATE_FILE), 'utf8'));
        if (!Number.isFinite(state.at)) return null;
        return Object.fromEntries([...new Set(urls.map(url => new URL(url).origin))]
            .map(origin => [origin, stateFor(state, origin)]));
    } catch { return null; }
}

function journalMatchPatterns(url) {
    const thread = vozTraceThreadId(url);
    const hostname = (thread ? 'voz.vn' : new URL(url).hostname).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const subdomain = thread ? '(?:[a-z0-9-]+\\.)*' : '';
    return {
        matchKey: articleTraceMatchKey(url),
        host: new RegExp(`(?<![\\w.-])${subdomain}${hostname}(?![\\w.-])`, 'i'),
        threadId: thread && new RegExp(`(^|[^0-9])${thread}([^0-9]|$)`),
        threadReference: thread && new RegExp(`\\bthread(?:Id|_id)?["']?(?:\\s*[:=#]\\s*|\\s+)["']?${thread}\\b`, 'i')
    };
}

function journalFailure(message, details, fetched) {
    const strategyError = /\[([\w-]+)\]:\s*(.+)/.exec(message);
    const taggedError = /^\[[^\]]*\b(?:FAILED|ERROR|STRATEGY REJECTED)\]\s*(.+)/i.exec(message);
    const error = typeof details?.error === 'string' ? details.error
        : strategyError?.[2] || taggedError?.[1].replace(/^https?:\/\/\S+:\s*/i, '');
    if (!error) return undefined;
    const strategy = typeof details?.strategy === 'string' ? details.strategy : strategyError?.[1];
    const page = vozTraceThreadId(fetched) && (getVozThreadPageNumber(fetched.replace(/\/threads\//i, '/t/')) || 1);
    return { error: redactTraceText(error), ...(strategy && { strategy: redactTraceText(strategy) }), ...(page && { page }) };
}

function journalEntry(text, patterns, verbose) {
    const parsed = /^(\S+) .+?: (.+)$/.exec(text);
    if (!parsed) return null;
    const [, timestamp, message] = parsed;
    const at = Date.parse(timestamp);
    if (!Number.isFinite(at)) return null;
    if (JOURNAL_DB_QUEUE.test(message)) return { at, timestamp, message, text: redactTraceText(text), scope: 'database context' };
    const noise = JOURNAL_NOISE.test(message);
    if (noise && !verbose) return null;

    const tag = /^\[([^\]]+)\]\s*(.*)$/.exec(message);
    const articleFetch = /^ARTICLE FETCH (FAILED|SUCCEEDED)$/i.exec(tag?.[1] || '');
    let details;
    if (tag?.[2].startsWith('{')) {
        try { details = JSON.parse(tag[2]); } catch {}
    }
    const addresses = typeof details?.url === 'string' ? [details.url] : (message.match(/https?:\/\/[^\s"'<>]+/gi) || [])
        .map(value => value.replace(/[),;:]+$/, ''));
    const fetched = addresses.map(value => value === patterns.matchKey ? value : normalizeTraceUrl(value))
        .find(value => value && articleTraceMatchKey(value) === patterns.matchKey);
    const direct = Boolean(fetched || (!addresses.length && patterns.threadReference?.test(message)));
    const host = patterns.host.test(message);
    const context = !articleFetch && !details?.url && !addresses.some(vozTraceThreadId) && host && JOURNAL_HOST_CONTEXT.test(message);
    if (noise ? !direct && !host : !direct && !context) return null;

    return {
        at, timestamp, message, text: redactTraceText(text), direct: direct && !noise,
        scope: noise ? 'periodic' : fetched ? 'article' : direct ? 'thread id' : 'host context',
        ...(fetched && { url: fetched }),
        failure: direct && !noise ? journalFailure(message, details, fetched) : undefined,
        success: direct && articleFetch?.[1].toUpperCase() === 'SUCCEEDED'
    };
}

function journalVerdict(entries, newestFailure, latestArticle) {
    if (!latestArticle) return 'Journal evidence is insufficient to identify what happened to this article.';
    const lastOutcome = entries.findLast(entry => entry.failure || entry.success);
    if (lastOutcome?.success) return newestFailure
        ? 'A matching article fetch succeeded after the latest recorded failure.'
        : 'A matching article fetch succeeded.';
    if (/returned page .* instead of the requested page/i.test(newestFailure?.error || '')) {
        return 'The latest matching fetch returned a different page than requested.';
    }
    const nearby = entries.filter(entry => entry.scope === 'host context' &&
        Math.abs(entry.at - latestArticle.at) <= JOURNAL_CONTEXT_MS);
    if ([newestFailure?.error, ...nearby.map(entry => entry.message)].some(message => /\bpaused\b/i.test(message || ''))) {
        return 'The journal shows a background fetch pause for this publisher.';
    }
    if ([newestFailure?.error, ...nearby.map(entry => entry.message)].some(message =>
        /\b(?:verification|403|429)\b|\bchallenge\b(?!\s*=\s*false)/i.test(message || ''))) {
        return 'The journal suggests publisher verification or an HTTP 403/429 block.';
    }
    const wait = Math.max(0, ...nearby.map(entry => Number(/\[FETCH LANE\].*\bwaitedMs=(\d+)\b/i.exec(entry.message)?.[1]) || 0));
    if (wait >= GAP_MS) return `A nearby publisher fetch waited ${duration(wait)} in the fetch lane.`;
    return newestFailure ? 'The journal records a matching fetch failure.' : 'The journal records activity for this article.';
}

function summarizeJournal(stdout, patterns, { verbose, limit }) {
    const candidates = stdout.split('\n').reverse().map(line => journalEntry(line, patterns, verbose)).filter(Boolean);
    const anchors = candidates.filter(entry => entry.direct);
    let anchor = 0;
    const entries = candidates.filter(entry => {
        if (entry.scope !== 'host context' && entry.scope !== 'database context') return true;
        while (anchors[anchor]?.at < entry.at - JOURNAL_CONTEXT_MS) anchor++;
        return anchors[anchor]?.at <= entry.at + JOURNAL_CONTEXT_MS;
    });

    const groups = [], errors = new Map();
    let newestFailure;
    for (const entry of entries) {
        const previous = groups.at(-1);
        if (previous?.message === entry.message) groups[groups.length - 1] = { ...entry, count: previous.count + 1 };
        else groups.push({ ...entry, count: 1 });
        if (!entry.failure) continue;
        const key = JSON.stringify(entry.failure);
        const count = (errors.get(key)?.count || 0) + 1;
        errors.set(key, { ...entry.failure, count });
        newestFailure = { ...entry.failure, timestamp: entry.timestamp, url: entry.url };
    }

    // Prefer direct evidence, then nearby activity, then verbose telemetry.
    const rank = entry => entry.direct ? 2 : entry.scope.endsWith(' context') ? 1 : 0;
    const selected = new Set([...groups].reverse().sort((a, b) => rank(b) - rank(a)).slice(0, limit));
    const lines = groups.filter(entry => selected.has(entry)).map(({ scope, url, text, count }) => ({
        exact: scope === 'article', scope, ...(url && { url }), text, count
    }));
    return {
        lines, errors: [...errors.values()].sort((a, b) => b.count - a.count), newestFailure,
        verdict: journalVerdict(entries, newestFailure, anchors.at(-1))
    };
}

async function readJournal(url, cutoff, options) {
    const patterns = journalMatchPatterns(url);
    const hostContext = patterns.threadId && !options.verbose ? `(?=.*(?:${JOURNAL_HOST_CONTEXT.source}))` : '';
    const selectors = [`${hostContext}.*${patterns.host.source}`, JOURNAL_DB_QUEUE.source];
    if (patterns.threadId) selectors.push(`.*${patterns.threadId.source}`);
    // Filter before journalctl applies its entry limit, and read newest first so
    // a timeout or byte limit still leaves the latest complete messages.
    const excludeNoise = options.verbose ? '' : `(?!${JOURNAL_NOISE.source})`;
    const grep = `^${excludeNoise}(?:${selectors.join('|')})`;
    let stdout, error;
    try {
        ({ stdout } = await exec('journalctl', ['-u', 'rss-reader.service', `--since=@${Math.floor(cutoff / 1000)}`,
            '--no-pager', '--full', '--output=short-iso', '--reverse', '--case-sensitive=no', `--grep=${grep}`, `--lines=${JOURNAL_SCAN_LINES}`],
        { timeout: 8000, killSignal: 'SIGKILL', maxBuffer: JOURNAL_MAX_BYTES, encoding: 'buffer' }));
    } catch (failure) {
        stdout = failure.stdout;
        const stderr = failure.stderr?.toString().trim();
        if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') error = 'Journal scan reached the byte limit.';
        else if (failure.killed) error = 'Journal scan timed out.';
        else if (failure.code === 'ENOENT') error = 'journalctl is unavailable.';
        else if (failure.code !== 1 || stderr || !['', '-- No entries --'].includes(stdout?.toString().trim() || '')) {
            error = stderr || 'journalctl failed.';
        }
        if (stdout && error) stdout = stdout.subarray(0, stdout.lastIndexOf(10) + 1);
    }
    return { ...summarizeJournal(stdout?.toString() || '', patterns, options), ...(error && { error: redactTraceText(error) }) };
}

function journalFailureText({ error, strategy, page }) {
    const details = [strategy, page && `page-${page}`].filter(Boolean).join(', ');
    return details ? `${error} (${details})` : error;
}

export function formatArticleReport({ url, since, traces, clientOnly, current, journal }) {
    const lines = [`Article ${url} · last ${since}`];
    for (const trace of traces) {
        lines.push('', `${new Date(trace.startedAt).toISOString()}  ${trace.id}  ${trace.lane || '-'} ${trace.source || ''} (${trace.userInitiated ? 'interactive' : 'background'})`);
        lines.push(`  URL ${trace.url}`);
        if (trace.aliases?.length) lines.push(`  Aliases ${trace.aliases.join(', ')}`);
        if (trace.parentTraceId) lines.push(`  Triggered by ${trace.parentTraceId}`);
        if (trace.foregroundTraceId && trace.foregroundTraceId !== trace.parentTraceId) {
            lines.push(`  Shared with ${trace.foregroundTraceId}`);
        }
        for (const point of articleTimeline(trace)) {
            if (point.gap) lines.push(`  … ${duration(point.gap)} outside recorded spans …`);
            lines.push(`  +${String(point.at).padStart(6)}ms  ${point.text}`);
        }
        if (trace.response.droppedEvents) lines.push(`  ${trace.response.droppedEvents} events exceeded the trace limit`);
        if (trace.client) lines.push(`  ${clientText(trace.client)}`);
        lines.push(`  Verdict — ${trace.verdict || articleVerdict(trace)}`);
    }
    for (const client of clientOnly) lines.push('', `${new Date(client.startedAt).toISOString()}  ${clientText(client)}`);
    if (journal) {
        lines.push('', 'No matching server trace. Recent journal evidence');
        for (const line of journal.lines) {
            const address = line.url && !line.text.includes(line.url) ? ` · ${line.url}` : '';
            const repeat = line.count > 1 ? ` ×${line.count}` : '';
            lines.push(`  [${line.scope}] ${line.text}${address}${repeat}`);
        }
        if (!journal.lines.length) lines.push('  No matching journal entries.');
        if (journal.error) lines.push(`  ${journal.error}`);
        if (journal.errors.length) {
            lines.push('  Failures in the scanned journal');
            for (const failure of journal.errors.slice(0, 5)) {
                lines.push(`    ${failure.count}× ${journalFailureText(failure)}`);
            }
            if (journal.errors.length > 5) lines.push(`    … ${journal.errors.length - 5} more error groups`);
            const failure = journal.newestFailure;
            lines.push(`  Newest failure — ${failure.timestamp} · ${journalFailureText(failure)}${failure.url ? ` · ${failure.url}` : ''}`);
        }
        lines.push(`  Verdict — ${journal.verdict}`);
    }
    if (current) {
        for (const [origin, state] of Object.entries(current)) {
            const age = Math.max(0, Date.now() - state.at);
            const queues = Object.values(state.queues).reduce((total, group) => total + Object.values(group)
                .reduce((count, queue) => count + queue.pending, 0), 0);
            const browser = state.browser[origin] || Object.values(state.browser)[0];
            lines.push('', `Host state for ${origin} · sampled ${duration(age)} ago${age > 45_000 ? ' (stale)' : ''}`,
                `  Publisher lane queue ${queues} pending · global foreground ${state.foreground?.pending ?? '?'} pending · global browser budget ${state.browserBudget?.pending ?? '?'} pending`,
                `  Shared page ${browser?.refreshing ? 'refreshing' : browser?.ready ? 'ready' : 'not ready'} · ${browser?.pending || 0} queued · ${browser?.active || 0} active`,
                `  Publisher cooldown ${state.cooldown ? `until ${new Date(state.cooldown.until).toISOString()}` : 'none recorded in memory'}`);
        }
    } else lines.push('', 'Host snapshot unavailable.');
    return lines.join('\n');
}

async function main() {
    const args = parseArguments(process.argv.slice(2));
    const { url, cutoff, since, json } = args;
    const directory = process.env.RSS_ARTICLE_DIAGNOSTICS_DIR || DEFAULT_DIRECTORY;
    const { traces, clientOnly } = await readArticleTraces(directory, url, cutoff);
    const report = { url, since, traces: traces.map(trace => ({ ...trace, verdict: articleVerdict(trace) })), clientOnly,
        current: await readCurrentState(directory, [url, ...traces.flatMap(trace => [trace.url, ...(trace.aliases || [])])]),
        journal: traces.length ? undefined : await readJournal(url, cutoff, args) };
    console.log(json ? JSON.stringify(report, null, 2) : formatArticleReport(report));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch(error => {
        console.error(error.message);
        console.error("Usage  npm run debug:article -- '<reader-url | article-url>' [--since 24h] [--limit 40] [--verbose] [--json]");
        process.exitCode = 1;
    });
}
