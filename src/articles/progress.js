import { retainVerificationNotice } from './verification-notice.js';

export function createArticleProgress() {
    const articleFetchProgress = new Map();
    const listeners = new Set();

    const articleReaderSessions = new Map();

    function updateArticleFetchProgress(requestId, stage, message, extra = {}) {
        if (!requestId) return;
        const state = {
            ...retainVerificationNotice(articleFetchProgress.get(requestId), extra),
            stage,
            message,
            ...extra,
            updatedAt: new Date().toISOString()
        };
        articleFetchProgress.set(requestId, state);
        for (const listener of listeners) listener(requestId, state);
    }

    function finishArticleFetchProgress(requestId, message, extra = {}) {
        updateArticleFetchProgress(requestId, 'complete', message, { ...extra, done: true });
        const finished = articleFetchProgress.get(requestId);
        const cleanup = setTimeout(() => {
            if (articleFetchProgress.get(requestId) === finished) articleFetchProgress.delete(requestId);
        }, 2 * 60 * 1000);
        if (cleanup.unref) cleanup.unref();
    }

    // --- ARTICLE CONTENT EXTRACTION ENDPOINT ---
    let activeForegroundRequests = 0;

    return {
        articleReaderSessions,
        updateArticleFetchProgress,
        finishArticleFetchProgress,
        onArticleProgress(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        get activeForegroundRequests() { return activeForegroundRequests; },
        set activeForegroundRequests(value) { activeForegroundRequests = value; },
        articleFetchProgress
    };
}
