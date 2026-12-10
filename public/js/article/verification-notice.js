const ReaderPublisherVerification = {
    remoteRequests: new WeakMap(),

    requestChanged(component, requestId) {
        const request = this.remoteRequests.get(component.__readerOwner || component);
        if (request && request.requestId !== requestId) this.closeRemote(component, { forget: true });
    },

    applyProgress(component, result, requestId) {
        if (!component.articleOverlayOpen || component.overlayRequestId !== requestId) return;
        if (component.overlayProgress?.publisherVerification?.backgroundVoz) return;
        if (result?.verificationCleared) {
            this.applyClearance(component, requestId);
            return;
        }
        if (component.overlayProgress?.verificationCleared) return;
        if ((component.overlayProgress?.done && !result?.done)
            || (result?.updatedAt && component.overlayProgress?.updatedAt > result.updatedAt)) return;
        const notice = result?.publisherVerification || component.overlayProgress?.publisherVerification;
        component.overlayProgress = { ...result, ...(notice ? { publisherVerification: notice } : {}) };
        if (notice?.remoteEligible && component.remoteVerificationAvailable === null) void this.loadRemoteStatus(component);
    },

    apply(component, result) {
        if (result?.verificationCleared) this.applyClearance(component, component.overlayRequestId);
        if (result?.publisherVerification && !component.overlayProgress?.verificationCleared) {
            component.overlayProgress = { ...component.overlayProgress, publisherVerification: result.publisherVerification };
            if (result.publisherVerification.remoteEligible && component.remoteVerificationAvailable === null) {
                void this.loadRemoteStatus(component);
            }
        }
    },

    applyVozBackground(component, notice) {
        if (component.remoteVerificationOpen) return;
        component.overlayProgress = { ...component.overlayProgress, verificationCleared: false };
        this.apply(component, { publisherVerification: { ...notice, backgroundVoz: true } });
    },

    clearVozBackground(component) {
        if (!component.overlayProgress?.publisherVerification?.backgroundVoz) return;
        component.overlayProgress = { ...component.overlayProgress, publisherVerification: null };
        this.closeRemote(component, { forget: true });
    },

    async loadRemoteStatus(component) {
        component.remoteVerificationAvailable = false;
        try {
            const response = await fetch('/api/remote-view/status');
            if (!response.ok) return;
            const { enabled, available } = await response.json();
            component.remoteVerificationAvailable = enabled === true && available === true;
        } catch {
            // Keep the existing local verification actions available.
        }
    },

    async openRemote(component) {
        const notice = component.overlayProgress?.publisherVerification;
        if (!component.articleOverlayOpen || !notice?.remoteEligible || !component.remoteVerificationAvailable || component.authLegacy) return;
        const owner = component.__readerOwner || component;
        const requestId = component.overlayRequestId;
        let request = this.remoteRequests.get(owner);
        if (request?.requestId !== requestId) {
            this.closeRemote(component, { forget: true });
            request = { requestId };
            this.remoteRequests.set(owner, request);
        }
        request.connection?.abort();
        request.stopStatusPoll?.();
        request.backgroundRequestId = notice.backgroundVoz ? notice.requestId : undefined;
        const connection = new AbortController();
        request.connection = connection;
        const current = () => request.connection === connection && component.overlayRequestId === requestId && component.articleOverlayOpen;

        component.remoteVerificationOpen = true;
        component.remoteVerificationState = 'connecting';
        component.remoteVerificationError = '';
        try {
            const response = await fetch('/api/remote-view/ticket', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ requestId: notice.requestId || requestId, viewOnly: component.remoteVerificationViewOnly, url: notice.url }),
                signal: connection.signal
            });
            if (!current()) return;
            if (response.status === 401) {
                component.authLegacy = true;
                this.closeRemote(component);
                return;
            }
            const result = await response.json().catch(() => null);
            if (!current()) return;
            if (!response.ok) throw new Error(result?.error || 'Could not start remote verification');
            const { ticket, wsPath, verificationId } = result;
            request.verificationId = verificationId;
            this.pollRemoteStatus(component, request, connection);
            const { default: RFB } = await import('/vendor/novnc/core/rfb.js');
            await component.$nextTick();
            if (!current()) return;
            const mount = component.$refs.remoteVerificationScreen;
            if (!mount) throw new Error('Remote screen unavailable');
            const url = new URL(wsPath, window.location.origin);
            url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
            url.searchParams.set('ticket', ticket);
            const rfb = new RFB(mount, url.href, { wsProtocols: ['binary'] });
            const previous = request.rfb;
            request.previousRfb = previous;
            request.rfb = rfb;
            rfb.resizeSession = false;
            rfb.qualityLevel = 6;
            rfb.compressionLevel = 2;
            rfb.showDotCursor = true;
            rfb.viewOnly = component.remoteVerificationViewOnly;
            this.applyFit(component, rfb);
            rfb.addEventListener('connect', () => {
                if (!current()) return;
                previous?.disconnect();
                request.previousRfb = null;
                component.remoteVerificationState = 'connected';
            });
            rfb.addEventListener('disconnect', () => {
                if (!current()) return;
                request.rfb = null;
                component.remoteVerificationState = 'disconnected';
            });
        } catch (error) {
            if (current()) {
                component.remoteVerificationError = error.message;
                component.remoteVerificationState = 'disconnected';
            }
        }
    },

    pollRemoteStatus(component, request, connection) {
        const poll = new AbortController();
        let polling = false;
        const interval = setInterval(async () => {
            if (polling || poll.signal.aborted || request.connection !== connection) return;
            polling = true;
            try {
                const response = await fetch('/api/remote-view/status?' + new URLSearchParams({ verificationId: request.verificationId }), {
                    signal: poll.signal,
                    cache: 'no-store'
                });
                const status = response.ok ? await response.json() : null;
                if (poll.signal.aborted || request.connection !== connection) return;
                if (status?.session?.active === false) stop();
                if (status?.verificationCleared) this.applyClearance(component, request.requestId, request.backgroundRequestId);
            } catch {
                // The next poll can recover from a transient connection error.
            } finally {
                polling = false;
            }
        }, 2000);
        const cap = setTimeout(stop, 3 * 60_000);
        function stop() {
            clearInterval(interval);
            clearTimeout(cap);
            poll.abort();
            if (request.stopStatusPoll === stop) request.stopStatusPoll = null;
        }
        request.stopStatusPoll = stop;
    },

    closeRemote(component, { forget = false, cleared = false } = {}) {
        const owner = component.__readerOwner || component;
        const request = this.remoteRequests.get(owner);
        if (request) {
            const connection = request.connection;
            request.connection = null;
            connection?.abort();
            request.stopStatusPoll?.();
            request.rfb?.disconnect();
            request.previousRfb?.disconnect();
            request.rfb = null;
            request.previousRfb = null;
            const verificationId = request.verificationId;
            request.verificationId = null;
            if (verificationId && !cleared) {
                void this.confirmRemoteClose(component, request.requestId, verificationId, request.backgroundRequestId);
            }
        }
        component.remoteVerificationOpen = false;
        component.remoteVerificationState = '';
        component.remoteVerificationError = '';
        if (forget) {
            this.remoteRequests.delete(owner);
            component.remoteVerificationViewOnly = false;
            component.remoteVerificationFit = true;
        }
    },

    async confirmRemoteClose(component, requestId, verificationId, backgroundRequestId) {
        try {
            const response = await fetch('/api/remote-view/close', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ verificationId })
            });
            if (response.ok && (await response.json()).verificationCleared) this.applyClearance(component, requestId, backgroundRequestId);
        } catch {
            // The server also checks the tab when the socket disconnects.
        }
    },

    applyFit(component, rfb) {
        const fit = component.remoteVerificationFit;
        rfb.scaleViewport = fit;
        rfb.clipViewport = !fit;
        rfb.dragViewport = !fit;
    },

    toggleFit(component) {
        component.remoteVerificationFit = !component.remoteVerificationFit;
        const rfb = this.remoteRequests.get(component.__readerOwner || component)?.rfb;
        if (rfb) this.applyFit(component, rfb);
    },

    toggleViewOnly(component) {
        component.remoteVerificationViewOnly = !component.remoteVerificationViewOnly;
        void this.openRemote(component);
    },

    applyClearance(component, requestId, backgroundRequestId) {
        if (!component.articleOverlayOpen || component.overlayRequestId !== requestId) return;
        if (backgroundRequestId) {
            if (component.overlayProgress?.publisherVerification?.requestId !== backgroundRequestId) return;
            component.overlayProgress = { ...component.overlayProgress, publisherVerification: null };
            this.closeRemote(component, { forget: true, cleared: true });
            return this.retryVozBackground(component);
        }
        component.overlayProgress = { ...component.overlayProgress, verificationCleared: true,
            publisherVerification: null, requiresHumanVerification: false };
        this.closeRemote(component, { forget: true, cleared: true });
        this.retryClearedArticle(component);
    },

    finishRemote(component, requestId) {
        if (!component.articleOverlayOpen || component.overlayRequestId !== requestId) return;
        if (component.overlayProgress.publisherVerification || component.overlayProgress.requiresHumanVerification) {
            component.overlayProgress = { ...component.overlayProgress, requiresHumanVerification: false, done: true };
        }
        this.retryClearedArticle(component);
    },

    retryClearedArticle(component) {
        if (component.overlayProgress.verificationCleared && !component.remoteVerificationRetried
            && !component.isLoadingOverlay && !component.overlayTryingMethod) {
            component.remoteVerificationRetried = true;
            this.retry(component, { remoteVerificationRetried: true });
        }
    },

    retry(component, options = {}) {
        if (!component.overlayArticle || component.isLoadingOverlay || component.overlayTryingMethod) return;
        if (component.overlayProgress?.publisherVerification?.backgroundVoz) return this.retryVozBackground(component);
        component.articleContentCache?.delete(component.articleReaderUrl(component.overlayArticle));
        component.openArticleOverlay({ ...component.overlayArticle, isCached: false }, { bypassCache: true, ...options });
    },

    retryVozBackground(component) {
        const url = component.articleReaderUrl(component.overlayArticle);
        return component.checkVozNewPostsInBackground(url, component.overlayArticle.feedUrl || '');
    }
};
window.ReaderPublisherVerification = ReaderPublisherVerification;
