import { authMiddleware } from '../middleware/auth.js';
import { classifyArticleFetchRequest } from '../articles/fetch-lanes.js';
import { traceError } from './article-trace.js';

const TRACE_ID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const CLIENT_OUTCOMES = new Set(['rendered', 'local-cache', 'external', 'http-error', 'network-error', 'article-error', 'render-error', 'aborted']);

export function articleTraceMiddleware(tracer) {
    return (req, res, next) => {
        if (!tracer || res.hasHeader('X-Article-Trace-Id')) return next();
        const lane = classifyArticleFetchRequest(req);
        const trace = tracer.start(req.query.url, {
            lane, source: 'article-route', priority: Number(lane.slice(1)), userInitiated: lane === 'p0'
        });
        if (!trace) return next();

        res.setHeader('X-Article-Trace-Id', trace.id);
        let response = {};
        const json = res.json;
        res.json = function (payload) {
            trace.alias(payload?.url);
            response = {
                outcome: payload?.error || payload?.liveRefreshFailed ? 'error' : 'ok',
                winner: payload?.liveRefreshFailed ? 'stale-cache'
                    : payload?.cached || payload?.sourceDeleted ? 'cache'
                        : payload?.openExternally ? 'external' : payload?.fetchStrategy,
                ...(payload?.error && traceError(payload.error))
            };
            return json.call(this, payload);
        };

        const complete = aborted => {
            const noBody = req.method === 'HEAD' || [204, 304].includes(res.statusCode);
            const bytes = noBody ? 0 : Number(res.getHeader('Content-Length'));
            trace.finish({
                ...response,
                outcome: aborted ? 'aborted' : res.statusCode >= 400 ? 'error' : response.outcome || 'ok',
                status: res.headersSent || !aborted ? res.statusCode : undefined,
                bytes: Number.isFinite(bytes) && !aborted ? bytes : undefined
            });
        };
        res.once('finish', () => complete(false));
        res.once('close', () => complete(!res.writableFinished));
        return trace.run(next);
    };
}

export function registerArticleTiming(app, tracer) {
    if (!tracer) return;
    app.post('/api/diagnostics/article-timing', authMiddleware, (req, res) => {
        const { url, id, firstContentMs, renderMs, downloadMs, clientTotalMs, outcome } = req.body || {};
        const timings = [firstContentMs, renderMs, downloadMs, clientTotalMs];
        if ((id != null && (typeof id !== 'string' || !TRACE_ID.test(id))) ||
            !CLIENT_OUTCOMES.has(outcome) ||
            timings.some(value => value != null && (!Number.isFinite(value) || value < 0 || value > 900_000)) ||
            !tracer.timing({ url, id: id || undefined, firstContentMs, renderMs, downloadMs, clientTotalMs, outcome })) {
            return res.sendStatus(400);
        }
        return res.status(204).end();
    });
}
