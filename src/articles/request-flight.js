import { currentArticleTrace, observeArticleWork } from '../diagnostics/article-trace.js';
import { withVerificationNotice } from './verification-notice.js';

// Share complete extraction only for equivalent reader requests. Keep policy,
// explicit refresh/reject, pagination and prefetch side effects isolated.
export function createArticleRequestFlight({ articleFetchProgress, updateArticleFetchProgress, finishArticleFetchProgress } = {}) {
    const flights = new Map();
    return function singleFlight(handler) {
        return async (req, res, next) => {
            if (!req.query.url || req.query.strategy || req.query.reject || req.query.exclude || req.query.bypassCache) return handler(req, res, next);
            const entries = Object.entries(req.query).filter(([key]) => !['requestId', '_t'].includes(key)).sort(([a], [b]) => a.localeCompare(b));
            const key = JSON.stringify(entries);
            const previous = flights.get(key);
            const requestId = String(req.query.requestId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
            if (previous) {
                updateArticleFetchProgress?.(requestId, 'fetching', 'Waiting for the article already being loaded…');
                const result = await observeArticleWork('request.join', { joinedTraceId: previous.traceId }, () => previous.promise);
                finishArticleFetchProgress?.(requestId, result.error || result.payload?.error ? 'Article loading failed.' : 'Article is ready.', {
                    articleUrl: result.articleUrl,
                    failed: Boolean(result.error || result.payload?.error),
                    ...(result.payload?.publisherVerification && { publisherVerification: result.payload.publisherVerification })
                });
                if (!res.destroyed && !res.writableEnded) {
                    if (result.error) return next(result.error);
                    return res.status(result.status).json(result.payload);
                }
                return;
            }
            let complete;
            const promise = new Promise(resolve => { complete = resolve; });
            flights.set(key, { promise, traceId: currentArticleTrace()?.id });
            const json = res.json.bind(res);
            let result, pendingCacheWrite;
            res.json = payload => { result = { status: res.statusCode || 200, payload: withVerificationNotice(res, payload) }; return json(result.payload); };
            try {
                await handler(req, res, next, work => { pendingCacheWrite = work; });
                result ||= { error: new Error('Article request ended without a response') };
            } catch (error) {
                result = { error };
                throw error;
            } finally {
                complete({ ...result, articleUrl: articleFetchProgress?.get(requestId)?.articleUrl || req.query.url });
                // Equivalent requests can keep using the resolved response
                // until the cache catches up. Existing joiners can leave now.
                const clear = () => flights.delete(key);
                if (pendingCacheWrite) pendingCacheWrite.then(clear, clear);
                else clear();
            }
        };
    };
}
