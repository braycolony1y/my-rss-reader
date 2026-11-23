const ReaderPublisherVerification = {
    remoteRequests: new WeakMap(),

    requestChanged(component, requestId) {
        const request = this.remoteRequests.get(component.__readerOwner || component);
        if (request && request.requestId !== requestId) this.closeRemote(component, { forget: true });
    },

    applyProgress(component, result, requestId) {
        if (!component.articleOverlayOpen || component.overlayRequestId !== requestId) return;
        if ((component.overlayProgress?.done && !result?.done)
            || (result?.updatedAt && component.overlayProgress?.updatedAt > result.updatedAt)) return;
        const notice = result?.publisherVerification || component.overlayProgress?.publisherVerification;
        component.overlayProgress = { ...result, ...(notice ? { publisherVerification: notice } : {}) };
        if (this.isPending(component)) {
            if (component.remoteVerificationAvailable === null) {
                void this.loadRemoteStatus(component);
            }
        } else if (component.remoteVerificationOpen) {
            this.closeRemote(component);
        }
        if (result?.done && !component.isLoadingOverlay && !component.overlayTryingMethod) {
            this.finishRemote(component, requestId, result.failed);
        }
    },

    apply(component, result) {
        if (result?.publisherVerification) {
            component.overlayProgress = { ...component.overlayProgress, publisherVerification: result.publisherVerification };
        }
    },

    isPending(component) {
        return component.articleOverlayOpen && (component.isLoadingOverlay || component.overlayTryingMethod)
            && component.overlayProgress.requiresHumanVerification === true && !component.overlayProgress.done;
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
        if (!this.isPending(component) || !component.remoteVerificationAvailable || component.authLegacy) return;
        const owner = component.__readerOwner || component;
        const requestId = component.overlayRequestId;
        this.closeRemote(component);
        let request = this.remoteRequests.get(owner);
        if (request?.requestId !== requestId) {
            request = { requestId, used: false };
            this.remoteRequests.set(owner, request);
        }
        const connection = new AbortController();
        request.connection = connection;
        const current = () => request.connection === connection && component.overlayRequestId === requestId && this.isPending(component);

        component.remoteVerificationOpen = true;
        component.remoteVerificationState = 'connecting';
        try {
            const response = await fetch('/api/remote-view/ticket', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ requestId, viewOnly: component.remoteVerificationViewOnly }),
                signal: connection.signal
            });
            if (!current()) return;
            if (response.status === 401) {
                component.authLegacy = true;
                this.closeRemote(component);
                return;
            }
            if (!response.ok) throw new Error('Could not start remote verification');
            const { ticket, wsPath } = await response.json();
            const { default: RFB } = await import('/vendor/novnc/core/rfb.js');
            await component.$nextTick();
            if (!current()) return;
            const mount = component.$refs.remoteVerificationScreen;
            if (!mount) throw new Error('Remote screen unavailable');
            const url = new URL(wsPath, window.location.origin);
            url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
            url.searchParams.set('ticket', ticket);
            const rfb = new RFB(mount, url.href, { wsProtocols: ['binary'] });
            request.rfb = rfb;
            rfb.resizeSession = false;
            rfb.qualityLevel = 6;
            rfb.compressionLevel = 2;
            rfb.showDotCursor = true;
            rfb.viewOnly = component.remoteVerificationViewOnly;
            this.applyFit(component, rfb);
            rfb.addEventListener('connect', () => {
                if (!current()) return;
                request.used = true;
                component.remoteVerificationState = 'connected';
            });
            rfb.addEventListener('disconnect', () => {
                if (!current()) return;
                request.rfb = null;
                component.remoteVerificationState = 'disconnected';
            });
        } catch {
            if (current()) component.remoteVerificationState = 'disconnected';
        }
    },

    closeRemote(component, { forget = false } = {}) {
        const owner = component.__readerOwner || component;
        const request = this.remoteRequests.get(owner);
        if (request) {
            const connection = request.connection;
            request.connection = null;
            connection?.abort();
            request.rfb?.disconnect();
            request.rfb = null;
        }
        component.remoteVerificationOpen = false;
        component.remoteVerificationState = '';
        if (forget) {
            this.remoteRequests.delete(owner);
            component.remoteVerificationViewOnly = false;
            component.remoteVerificationFit = true;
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

    finishRemote(component, requestId, failed) {
        if (!component.articleOverlayOpen || component.overlayRequestId !== requestId) return;
        if (component.overlayProgress.publisherVerification || component.overlayProgress.requiresHumanVerification) {
            component.overlayProgress = { ...component.overlayProgress, requiresHumanVerification: false, done: true };
        }
        const owner = component.__readerOwner || component;
        const request = this.remoteRequests.get(owner);
        if (request?.requestId !== requestId) return;
        this.closeRemote(component, { forget: true });
        if (request.used && failed && !component.remoteVerificationRetried) {
            component.remoteVerificationRetried = true;
            this.retry(component, { remoteVerificationRetried: true });
        }
    },

    retry(component, options = {}) {
        if (!component.overlayArticle || component.isLoadingOverlay) return;
        component.articleContentCache.delete(component.articleReaderUrl(component.overlayArticle));
        component.openArticleOverlay({ ...component.overlayArticle, isCached: false }, { bypassCache: true, ...options });
    }
};
window.ReaderPublisherVerification = ReaderPublisherVerification;
