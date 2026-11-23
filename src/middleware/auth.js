export function authenticate(req, res, auth = req.app?.locals.sessionAuth) {
    const session = auth?.verify(req);
    if (session) {
        auth.renew(res, req, session);
        req.authSession = session;
        return true;
    }
    req.authLegacy = auth?.hasLegacy(req) ?? false;
    return req.authLegacy;
}

export function authMiddleware(req, res, next) {
    if (authenticate(req, res)) return next();
    res.status(401).send('Unauthorized');
}

export function strictAuth(req, res, next) {
    req.authSession = req.app?.locals.sessionAuth?.verify(req);
    if (req.authSession) return next();
    res.set('Cache-Control', 'no-store').status(401).json({ error: 'Sign in again to continue', code: 'SESSION_REQUIRED' });
}
