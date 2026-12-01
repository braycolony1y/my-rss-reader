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

const exec = promisify(execFile);
const DEFAULT_DIRECTORY = fileURLToPath(new URL('../database_state/diagnostics/', import.meta.url));
const GAP_MS = 250;

function duration(ms) {
    return ms >= 1000 ? `${Number((ms / 1000).toFixed(2))}s` : `${Math.round(ms)}ms`;
}

export function parseArguments(args, now = Date.now()) {
    let input, json = false, since = '24h';
    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === '--json') json = true;
        else if (arg === '--since') since = args[++index];
        else if (arg.startsWith('-') || input) throw new Error('Expected one URL, an optional --since duration, and --json.');
        else input = arg;
    }
    const url = parseReaderArticleUrl(input);
    if (!url) throw new Error('Provide an HTTP(S) article URL or a reader URL with ?article= in its hash.');
    const match = /^(\d+)([smhd])$/i.exec(since || '');
    const units = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
    const interval = match && Number(match[1]) * units[match[2].toLowerCase()];
    if (!interval || !Number.isSafeInteger(interval) || interval > now) throw new Error('Use a positive --since duration such as 30m, 24h, or 7d.');
    return { url, json, since, cutoff: now - interval };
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

function eventText(event) {
    const name = {
        'queue.wait': `${event.queue} queue`, 'browser.queue.join': 'joined shared browser fetch',
        'request.join': 'joined existing article request', 'transport.join': 'joined active HTTP fetch',
        'browser.readiness': 'shared tab readiness', 'browser.verification': 'browser verification wait',
        'browser.profile-http': 'OpenCLI profile HTTP', 'browser.page-fetch': 'OpenCLI browser page',
        'browser.exact-reader': 'OpenCLI exact-page reader', 'cache.lookup': 'cache lookup',
        'cache.archive': 'Board Cache lookup', 'cache.write': 'cache write',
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
    for (const event of trace.events) {
        if (event.durationMs == null) points.push({ at: event.atMs, text: eventText(event) });
        else {
            points.push({ at: event.atMs, text: `start ${eventText({ ...event, outcome: undefined, error: undefined, status: undefined })}`, change: 1 });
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
    const { events, response, client } = trace;
    const paused = events.find(event => event.name === 'cooldown' && event.outcome === 'paused');
    if (paused) return `Cooldown paused background fetching for ${paused.source} until ${new Date(paused.retryAt).toISOString()}.`;
    const ranked = events.filter(event => event.durationMs > 0).sort((a, b) => b.durationMs - a.durationMs);
    const longest = ranked[0];
    const nested = longest?.name === 'strategy' && ranked.find(event =>
        event.name !== 'strategy' && event.atMs >= longest.atMs &&
        event.atMs + event.durationMs <= longest.atMs + longest.durationMs &&
        event.durationMs >= longest.durationMs * 0.5);
    const dominant = nested || longest;
    const gap = Math.max(0, ...articleTimeline(trace).map(point => point.gap || 0));
    const extraClient = (client?.renderMs ?? 0) - response.totalMs;
    if (extraClient > Math.max(1000, dominant?.durationMs ?? 0, gap)) {
        return `The browser reached a render frame ${duration(extraClient)} after the measured server time ended. Transit and client work are included.`;
    }
    if (gap > Math.max(500, dominant?.durationMs ?? 0)) return `${duration(gap)} elapsed outside recorded spans.`;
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

async function readJournal(url, cutoff) {
    const article = new URL(url);
    const escapedHost = article.hostname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const thread = vozTraceThreadId(url);
    const grep = thread ? `(^|[^0-9])${thread}([^0-9]|$)` : escapedHost;
    const matchKey = articleTraceMatchKey(url);
    try {
        const { stdout } = await exec('journalctl', ['-u', 'rss-reader.service', `--since=@${Math.floor(cutoff / 1000)}`,
            '--no-pager', '--output=short-iso', '--case-sensitive=no', `--grep=${grep}`, '--lines=80'],
        { timeout: 8000, maxBuffer: 2 * 1024 * 1024 });
        const filter = new RegExp(grep, 'i');
        const lines = stdout.trim().split('\n').filter(line => filter.test(line)).map(line => {
            const fetched = (line.match(/https?:\/\/[^\s"'<>]+/gi) || [])
                .map(value => normalizeTraceUrl(value.replace(/[),;]+$/, '')))
                .find(value => articleTraceMatchKey(value) === matchKey);
            return { exact: Boolean(fetched), ...(fetched && { url: fetched }), text: redactTraceText(line) };
        });
        return { lines };
    } catch (error) {
        if (error.code === 1 && !error.stderr?.trim() && (!error.stdout?.trim() || error.stdout.trim() === '-- No entries --')) {
            return { lines: [] };
        }
        const reason = error.code === 'ENOENT' ? 'journalctl is unavailable' : (error.stderr?.trim() || 'journalctl failed or timed out');
        return { lines: [], error: redactTraceText(reason) };
    }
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
            const label = line.exact ? 'article' : vozTraceThreadId(url) ? 'thread id' : 'host';
            const address = line.url && !line.text.includes(line.url) ? ` · ${line.url}` : '';
            lines.push(`  [${label}] ${line.text}${address}`);
        }
        if (!journal.lines.length) lines.push(`  ${journal.error || 'No matching journal entries.'}`);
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
        journal: traces.length ? undefined : await readJournal(url, cutoff) };
    console.log(json ? JSON.stringify(report, null, 2) : formatArticleReport(report));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch(error => {
        console.error(error.message);
        console.error("Usage  npm run debug:article -- '<reader-url | article-url>' [--since 24h] [--json]");
        process.exitCode = 1;
    });
}
