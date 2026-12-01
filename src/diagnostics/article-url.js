import { createHash } from 'node:crypto';
import { normalizeArticleSourceUrl } from '../article-source-state.js';
import { buildVozThreadPageUrl } from '../voz-thread-state.js';

const privateParam = /token|secret|pass(?:word|code|wd)?|cookie|auth|credential|signature|session|api[-_]?key|^(?:key|sig|jwt|code|sid|sso|access|email|user|username|ticket|nonce|state|cf_clearance|x-amz-.*|x-goog-.*)$/i;
const trackingParam = /^(?:utm_.*|_cb|fbclid|gclid|mc_cid|mc_eid)$/i;
const numericIdentity = /^(?:id|aid|article_?id|item|p|page|post|story_?id|thread_?id)$/i;
const readerRoute = /^(?:all|board|category|classic|feed|smart|stories|top)(?:[/?]|$)/i;

export function normalizeTraceUrl(value) {
    if (typeof value !== 'string' || value.length > 8192) return '';
    let url;
    try { url = new URL(normalizeArticleSourceUrl(value)); }
    catch { return ''; }
    if (!['https:', 'http:'].includes(url.protocol)) return '';
    url.username = '';
    url.password = '';
    url.hash = '';

    const other = new URLSearchParams();
    const params = new URLSearchParams(url.search);
    params.sort();
    url.search = '';
    for (const [key, value] of params) {
        if (privateParam.test(key) || trackingParam.test(key)) continue;
        if (numericIdentity.test(key) && /^\d{1,16}$/.test(value)) url.searchParams.append(key, value);
        else other.append(key, value);
    }
    // Preserve identity for query-routed publishers without storing arbitrary values.
    if (other.size) url.searchParams.set('_query', createHash('sha256').update(other.toString()).digest('hex').slice(0, 24));
    url.searchParams.sort();
    return url.href.length <= 2048 ? url.href : '';
}

export function vozTraceThreadId(value) {
    try {
        const url = new URL(value);
        if (url.hostname === 'voz.vn' || url.hostname.endsWith('.voz.vn')) {
            return url.pathname.match(/^\/(?:t|threads)\/(?:[^/]*\.)?(\d+)(?:\/|$)/i)?.[1];
        }
    } catch {}
    return undefined;
}

export function articleTraceMatchKey(url) {
    const thread = vozTraceThreadId(url);
    return thread ? `voz:${thread}` : url;
}

export function unpagedTraceUrl(url) {
    return vozTraceThreadId(url) ? buildVozThreadPageUrl(url, 1) : url;
}

export function parseReaderArticleUrl(value) {
    let url;
    try { url = new URL(value); }
    catch { return ''; }
    if (!['https:', 'http:'].includes(url.protocol)) return '';
    const hash = url.hash.slice(1);
    const marker = hash.lastIndexOf('?article=');
    if (marker !== -1) {
        try { return normalizeTraceUrl(decodeURIComponent(hash.slice(marker + '?article='.length))); }
        catch { return ''; }
    }
    if (url.hostname === 'rss.cht.edu.vn' || (url.pathname === '/' && readerRoute.test(hash))) return '';
    return normalizeTraceUrl(value);
}

export function redactTraceText(value) {
    return String(value ?? '').slice(0, 4096)
        .replace(/https?:\/\/[^\s"'<>]+/gi, raw => {
            try {
                const url = new URL(raw);
                return url.origin + url.pathname;
            } catch { return '[redacted URL]'; }
        })
        .replace(/https?%3a%2f%2f[^\s"'<>]+/gi, '[redacted encoded URL]')
        .replace(/\b(?:set-cookie|cookie|proxy-authorization|authorization)\b["']?\s*[:=][^\r\n]*/gi, '[redacted header]')
        .replace(/\b(?:bearer|basic)\s+[^\s,;]+/gi, '[redacted credential]')
        .replace(/[\w%.-]+["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;&}]+)/g, pair =>
            privateParam.test(pair.match(/^[\w%.-]+/)[0]) ? '[redacted value]' : pair)
        .replace(/\?[^\s"']*=[^\s"']*/g, '?[redacted]')
        .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
        .slice(0, 350);
}
