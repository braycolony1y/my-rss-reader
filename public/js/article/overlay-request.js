// Abort the old reader transport when its owner closes or switches articles.
// Request IDs still guard every response, including transports without abort.
const ReaderOverlayRequest = {
    owners: new WeakMap(),
    cancel(app) {
        this.owners.get(app.__readerOwner || app)?.controller?.abort();
        this.owners.delete(app.__readerOwner || app);
    },
    fetch(app, requestId, url) {
        let owner = this.owners.get(app.__readerOwner || app);
        if (owner?.requestId !== requestId) {
            this.cancel(app);
            owner = {requestId, controller: typeof AbortController === 'function' ? new AbortController() : null};
            this.owners.set(app.__readerOwner || app, owner);
        }
        return fetch(url, {signal: owner.controller?.signal});
    }
};

// One small same-origin report per open, including opens served from memory.
ReaderOverlayRequest.timing = function (url, startedAt = performance.now()) {
    let sent = false;
    let id;
    let downloadMs;
    const elapsed = () => Math.round(performance.now() - startedAt);
    const send = (outcome, firstContentMs, renderMs) => {
        if (sent) return;
        sent = true;
        try {
            const body = JSON.stringify({ url, id, outcome, clientTotalMs: elapsed(), downloadMs, firstContentMs, renderMs });
            void fetch('/api/diagnostics/article-timing', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                keepalive: true,
                body
            }).catch(() => {});
        } catch {}
    };
    return {
        response(res) { id = res.headers?.get('X-Article-Trace-Id') || undefined; },
        downloaded() { downloadMs = elapsed(); },
        error: send,
        render(app, requestId, outcome) {
            const current = () => app.articleOverlayOpen && app.overlayRequestId === requestId;
            app.$nextTick(() => {
                if (!current()) return send('aborted');
                const firstContentMs = app.overlayContent ? elapsed() : undefined;
                // The second frame follows a paint opportunity for the article DOM.
                // Hidden tabs have no reliable paint observation.
                if (document.visibilityState === 'hidden') return send(outcome, firstContentMs);
                const timeout = setTimeout(() => send(current() ? outcome : 'aborted', firstContentMs), 2000);
                requestAnimationFrame(() => requestAnimationFrame(() => {
                    clearTimeout(timeout);
                    if (current()) send(outcome, firstContentMs, elapsed());
                    else send('aborted');
                }));
            });
        }
    };
};
