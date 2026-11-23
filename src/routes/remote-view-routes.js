import express from 'express';
import { fileURLToPath } from 'node:url';
import { authMiddleware, strictAuth } from '../middleware/auth.js';
import { createRemoteViewOriginCheck, REMOTE_VIEW_WS_PATH } from '../remote-view/upgrade.js';

export function isRemoteVerificationPending(progress) {
    return progress?.requiresHumanVerification === true && !progress.done;
}

export function registerRemoteViewRoutes({
    app, progress, tickets, bridge, allowedOrigins, enabled, revealVerification
}) {
    const allowed = createRemoteViewOriginCheck({ allowedOrigins });

    app.get('/api/remote-view/status', authMiddleware, (req, res) => {
        res.set('Cache-Control', 'no-store');
        res.json({ enabled, available: bridge.available(), session: bridge.status() });
    });

    app.post('/api/remote-view/ticket', strictAuth, (req, res) => {
        res.set('Cache-Control', 'no-store');
        if (!allowed(req)) return res.sendStatus(403);
        if (!enabled) return res.sendStatus(404);
        const { requestId, viewOnly = false } = req.body || {};
        if (typeof requestId !== 'string' || typeof viewOnly !== 'boolean') return res.sendStatus(400);
        const state = progress.articleFetchProgress.get(requestId);
        if (!isRemoteVerificationPending(state)) return res.status(409).json({ error: 'Article verification is no longer pending.' });
        if (!bridge.available()) return res.status(503).json({ error: 'Remote verification is unavailable.' });
        if (state.verificationUrl) revealVerification?.(state.verificationUrl, requestId);
        res.json({ ...tickets.issue({ sessionId: req.authSession.sessionId, requestId, viewOnly }), wsPath: REMOTE_VIEW_WS_PATH });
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
