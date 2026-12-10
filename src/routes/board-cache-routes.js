import { measureLoopStage } from '../observability/loop-gap.js';
import { articleTraceMiddleware } from '../diagnostics/article-http.js';
import { observeArticleWork, traceEvent } from '../diagnostics/article-trace.js';
import { canonicalIdentity, meaningfulVersions } from '../board/thread-model.js';
import { authMiddleware } from '../middleware/auth.js';
import { isLiveArticleRequest } from '../articles/fetch-lanes.js';
import { publishAppEvent } from '../events.js';
export function registerBoardCacheRoutes({ app, boardCache, articleTracer }) {
    app.post('/api/board-cache/view', async (req, res) => {
        try {
            const url = String(req.body?.url || '').trim();
            const viewerId = String(req.body?.viewerId || '').trim();

            if (!url) {
                return res.status(400).json({
                    error: 'url is required'
                });
            }

            if (viewerId.length > 120) {
                return res.status(400).json({
                    error: 'viewerId is too long'
                });
            }

            const active =
                req.body?.active !== false;

            let threadId = null;

            if (active) {
                threadId =
                    boardCache.touchView(
                        url,
                        viewerId
                    );

                /*
                 * A newly opened article should not wait for the next cron
                 * minute when the scheduler is currently idle.
                 *
                 * tick() is itself single-flight, so this cannot create a
                 * second overlapping maintenance cycle.
                 */
                if (
                    req.body?.kick === true
                ) {
                    void boardCache.tick()
                        .catch(error =>
                            console.warn(
                                '[CACHE VIEW KICK]',
                                error.message
                            )
                        );
                }
            } else {
                boardCache.clearView(
                    url,
                    viewerId
                );
            }

            res.json({
                success: true,
                active,
                threadId
            });
        } catch (error) {
            res.status(500).json({
                error: error.message
            });
        }
    });

    app.get('/api/article-content', authMiddleware, articleTraceMiddleware(articleTracer), async (req, res, next) => {
        if (!req.query.url || isLiveArticleRequest(req.query)) return next();
        try {
            // Retained history must not replace live content after leaving Cache.
            if (!await boardCache.managed(req.query.url)) return next();
            res.set('Cache-Control', 'no-store');
            const payload = await observeArticleWork('cache.archive', {}, () => boardCache.articlePage(req.query.url));
            if (!payload) return next();
            traceEvent('cache', { outcome: 'archive hit' });
            measureLoopStage('board.archive-response', () => res.json(payload));
        } catch (e) { next(e); }
    });
    app.get('/api/board-cache', authMiddleware, async (req, res) => {
        res.set('Cache-Control', 'no-store');
        res.json(await boardCache.status());
    });
    app.post('/api/board-cache/folder', authMiddleware, async (req, res) => {
        try {
            const result = await boardCache.setFolder(req.body.article, req.body.folder, { compact: req.body.compact === true });
            const article = req.body.article;
            const threadId = result?.thread_id || result?.cacheMember?.thread_id || canonicalIdentity(article);
            publishAppEvent('board-cache-changed', {
                kind: 'folder', threadId,
                url: result?.url || (typeof article === 'string' ? article : article?.link),
                originalLink: article?.originalLink,
                cacheMember: result?.cacheMember ? { ...result.cacheMember, article: undefined } : null,
                folder: result?.thread_id ? result.folder : req.body.folder
            });
            res.json(result);
        }
        catch (e) { res.status(400).json({ error: e.message }); }
    });
    app.put('/api/board-cache/rules', authMiddleware, async (req, res) => {
        try {
            const rules = await boardCache.saveRules(req.body.rules);
            publishAppEvent('board-cache-changed', { kind: 'rules' });
            res.json({ rules });
        }
        catch (e) { res.status(400).json({ error: e.message }); }
    });
    app.post('/api/board-cache/active', authMiddleware, async (req, res) => {
        if (typeof req.body.active !== 'boolean') return res.status(400).json({ error: 'Active must be On or Off' });
        try {
            await boardCache.setActive(req.body.url, req.body.active);
            publishAppEvent('board-cache-changed', { kind: 'active', url: req.body.url, active: req.body.active });
            res.json({ success: true });
        }
        catch (e) { res.status(400).json({ error: e.message }); }
    });
    app.get('/api/board-cache/archive', authMiddleware, async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const archive = await boardCache.archive(req.query.url);
            if (archive) for (const post of Object.values(archive.posts)) post.versions = meaningfulVersions(post, archive.url);
            res.json({ archive });
        }
        catch (e) { res.status(400).json({ error: e.message }); }
    });
}
