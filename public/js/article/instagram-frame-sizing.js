const ReaderInstagramFrameSizing = (() => {
    const installed = new WeakSet();
    const origins = new Set(['https://www.instagram.com', 'https://instagram.com']);
    const embedPath = /^\/(?:p|reel|tv)\/[\w-]+\/embed(?:\/captioned)?\/?$/;

    function install(view) {
        if (installed.has(view)) return;
        installed.add(view);
        view.addEventListener('message', event => {
            if (!origins.has(event.origin) || !event.source) return;

            let message = event.data;
            if (typeof message === 'string') {
                try {
                    message = JSON.parse(message);
                } catch {
                    return;
                }
            }
            if (message?.type !== 'MEASURE') return;
            const height = message.details?.height;
            if (!Number.isFinite(height) || height <= 0 || height >= 100000) return;

            // Cached posts predate the VOZ Instagram class, so check the frame URL.
            for (const frame of view.document.querySelectorAll('iframe[src]')) {
                if (frame.contentWindow !== event.source) continue;
                let url;
                try {
                    url = new URL(frame.src);
                } catch {
                    return;
                }
                if (!origins.has(url.origin) || !embedPath.test(url.pathname)) return;
                frame.style.setProperty('height', `${Math.ceil(height)}px`, 'important');
                return;
            }
        });
    }

    return { install };
})();
