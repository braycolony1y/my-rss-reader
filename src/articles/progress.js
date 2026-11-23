import { retainVerificationNotice } from './verification-notice.js';
import { VERIFICATION_RECORD_MS } from './publisher-verification.js';

export function createArticleProgress() {
    const articleFetchProgress = new Map();
    const listeners = new Set();

    const articleReaderSessions = new Map();

    function updateArticleFetchProgress(requestId, stage, message, extra = {}) {
        if (!requestId) return;
        const previous = articleFetchProgress.get(requestId);
        const state = {
            ...(previous?.articleUrl && { articleUrl: previous.articleUrl }),
            ...retainVerificationNotice(previous, extra),
            ...(previous?.verificationCleared && { verificationCleared: true, publisherVerification: null }),
            ...(previous?.done && stage === 'verification' && { done: true, failed: previous.failed }),
            ...extra,
            stage,
            message,
            updatedAt: new Date().toISOString()
        };
        if (state.verificationCleared) {
            state.publisherVerification = null;
            state.requiresHumanVerification = false;
            if (state.stage === 'verification') state.stage = previous?.done ? 'complete' : 'fetching';
        }
        articleFetchProgress.set(requestId, state);
        if (state.done) {
            const notice = state.publisherVerification;
            const retention = state.failed && notice?.remoteEligible
                ? Math.max(VERIFICATION_RECORD_MS, (notice.retryAt || 0) - Date.now()) : 120_000;
            const cleanup = setTimeout(() => {
                if (articleFetchProgress.get(requestId) === state) articleFetchProgress.delete(requestId);
            }, Math.min(retention, 2_147_483_647));
            cleanup.unref();
        }
        for (const listener of listeners) listener(requestId, state);
    }

    function finishArticleFetchProgress(requestId, message, extra = {}) {
        updateArticleFetchProgress(requestId, 'complete', message, { ...extra, done: true });
    }

    function clearArticleVerification(requestId) {
        const state = articleFetchProgress.get(requestId);
        updateArticleFetchProgress(requestId, state?.done ? 'complete' : 'fetching', 'Publisher verification cleared.', {
            ...state, verificationCleared: true, publisherVerification: null, requiresHumanVerification: false
        });
    }

    // --- ARTICLE CONTENT EXTRACTION ENDPOINT ---
    let activeForegroundRequests = 0;

    return {
        articleReaderSessions,
        updateArticleFetchProgress,
        finishArticleFetchProgress,
        clearArticleVerification,
        onArticleProgress(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        get activeForegroundRequests() { return activeForegroundRequests; },
        set activeForegroundRequests(value) { activeForegroundRequests = value; },
        articleFetchProgress
    };
}
