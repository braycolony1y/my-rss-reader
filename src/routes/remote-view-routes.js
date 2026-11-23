import express from 'express';
import { fileURLToPath } from 'node:url';
import { authMiddleware, strictAuth } from '../middleware/auth.js';
import { createRemoteViewOriginCheck, REMOTE_VIEW_WS_PATH } from '../remote-view/upgrade.js';

export function registerRemoteViewRoutes({
    app, progress, tickets, bridge, allowedOrigins, enabled, verification
}) {
    const allowed = createRemoteViewOriginCheck({ allowedOrigins, trustProxy: app.get('trust proxy fn') });

    app.get('/api/remote-view/status', authMiddleware, (req, res) => {
        res.set('Cache-Control', 'no-store');
        const status = req.authSession && typeof req.query.verificationId === 'string'
            ? verification.status(req.query.verificationId, req.authSession.sessionId) : null;
        const session = status?.active === false ? { active: false } : bridge.status();
        if (status?.active) session.active = true;
        res.json({ enabled, available: bridge.available(), session,
            ...(status && { verificationCleared: status.verificationCleared }) });
    });

    app.post('/api/remote-view/ticket', strictAuth, async (req, res) => {
        res.set('Cache-Control', 'no-store');
        if (!allowed(req)) return res.sendStatus(403);
        if (!enabled) return res.sendStatus(404);
        const { requestId, viewOnly = false, url } = req.body || {};
        if (typeof requestId !== 'string' || typeof viewOnly !== 'boolean' || (url !== undefined && typeof url !== 'string')) {
            return res.sendStatus(400);
        }
        try {
            const target = await verification.target(progress.articleFetchProgress.get(requestId), url);
            if (!target) return res.status(409).json({ error: 'There is no current publisher verification for this article. Retry the article to check again.' });
            if (!bridge.available()) return res.status(503).json({ error: 'Remote verification is unavailable.' });
            const details = { sessionId: req.authSession.sessionId, requestId, viewOnly, ...target };
            const verificationId = await verification.prepare(details);
            if (!verificationId) return res.status(503).json({ error: 'Could not open the publisher in the reader’s browser.' });
            res.json({ ...tickets.issue({ ...details, verificationId }), verificationId, wsPath: REMOTE_VIEW_WS_PATH });
        } catch (error) {
            if (error.status === 409 || error.status === 503) return res.status(error.status).json({ error: error.message });
            console.warn('[REMOTE VIEW] Could not issue verification ticket:', error.message);
            res.status(503).json({ error: 'Remote verification is unavailable.' });
        }
    });

    app.post('/api/remote-view/close', strictAuth, async (req, res) => {
        res.set('Cache-Control', 'no-store');
        if (!allowed(req)) return res.sendStatus(403);
        const { verificationId } = req.body || {};
        if (typeof verificationId !== 'string') return res.sendStatus(400);
        res.json(await verification.close(verificationId, req.authSession.sessionId));
    });

    const novnc = express.Router();
    for (const directory of ['core', 'vendor']) {
        const root = fileURLToPath(new URL(`../../node_modules/@novnc/novnc/${directory}/`, import.meta.url));
        novnc.use('/' + directory, express.static(root, {
            index: false, redirect: false, setHeaders: res => res.setHeader('Cache-Control', 'private, no-store')
        }));
    }
    app.use('/vendor/novnc', strictAuth, novnc, (_req, res) => res.sendStatus(404));
}
