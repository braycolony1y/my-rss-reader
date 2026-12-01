import { currentArticleTrace, traceBackgroundArticle } from '../diagnostics/article-trace.js';
import {runPublisherFallbacks} from './publisher-fallbacks.js';
import {getCurrentArticleFetchLaneContext} from './fetch-lanes.js';

// Buffer the handler's final verdict so caught method failures are committed
// before sending JSON. Cache hits do not count as successful live recovery.
export function articleFallbackRequest(handler) {
    return async (req, res, next, keepFlightUntil) => {
        if (!req.query?.url) return handler(req, res, next);
        const json = res.json;
        let payload, responded = false, afterResponse;
        res.json = value => {payload = value; responded = true; return res;};
        const context = getCurrentArticleFetchLaneContext();
        try {
            await runPublisherFallbacks(req.query.url, async () => {
                await handler(req, res, next, task => { afterResponse = task; });
                return payload;
            }, {kind: 'article', lane: context.lane, context, join: false, lazyAdmission: true});
        } catch (error) {
            if (error.code !== 'SOURCE_COOLDOWN') throw error;
            payload = {error: error.message, url: req.query.url, retryAt: error.retryAt};
            responded = true;
        } finally {
            res.json = json;
        }
        if (responded) {
            if (afterResponse && !payload?.error) {
                // Register before sending JSON. The task starts on the next
                // microtask, after the real response has been sent to Express.
                const work = Promise.resolve().then(afterResponse);
                currentArticleTrace()?.deferFinishUntil(work);
                keepFlightUntil?.(work);
            }
            return res.json(payload);
        }
    };
}

export function articleFallbackAcquisition(acquire, options = {}) {
    return (url, ...args) => {
        const run = () => runPublisherFallbacks(url, () => acquire(url, ...args), {
            kind: 'article', join: false, lazyAdmission: true, ...options
        });
        return currentArticleTrace() ? run()
            : traceBackgroundArticle(url, { lane: options.lane || 'p3', source: 'article-acquisition' }, run);
    };
}
