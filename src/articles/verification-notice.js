import { getCurrentArticleFetchLaneContext } from './fetch-lanes.js';
import { sourceCooldown } from './source-cooldown.js';
import { publisherVerificationError, publisherVerificationRecords, verificationTarget } from './publisher-verification.js';
import {deferPublisherVerification} from './publisher-fallbacks.js';

export function notifyReaderVerification(url, context = getCurrentArticleFetchLaneContext(), verificationUrl = url) {
    publisherVerificationRecords.record(verificationUrl, 'opencli-reader');
    context.onVerification?.({ url: verificationUrl, remoteEligible: true }, { immediate: true });
    if (deferPublisherVerification(url, publisherVerificationError())) return;
    // Human waiting is already in progress; record before that wait finishes.
    const recorded = sourceCooldown.record(url, publisherVerificationError());
    context.publisherRecovery?.track(recorded);
    void recorded.catch(error => console.error('[SOURCE COOLDOWN]', error.message));
}

export function createVerificationNoticeMiddleware(updateProgress) {
    return (req, res, next) => {
        const context = getCurrentArticleFetchLaneContext();
        const json = res.json.bind(res);
        let pendingDetails;
        const publish = details => {
            const target = verificationTarget(details.url);
            const record = publisherVerificationRecords.recent(target?.origin);
            const notice = {
                ...details,
                ...(target && { origin: target.origin }),
                remoteEligible: Boolean(target && (record || details.remoteEligible
                    || (context.remoteVerificationSupported && details.retryAt > Date.now()))),
                message: 'This site is asking for a security check. Tap “Solve it here” to complete it in the reader’s browser, or open the original article.'
            };
            updateProgress(context.requestId, 'verification', notice.message, { publisherVerification: notice });
            return notice;
        };
        context.onVerification = (details, { immediate = false } = {}) => {
            if (context.lane !== 'p0') return;
            pendingDetails = details;
            if (immediate) publish(details);
        };
        // The fallback chain can still recover from a challenge or cooldown.
        res.finalizeVerificationNotice = payload => {
            const details = pendingDetails;
            pendingDetails = undefined;
            if (details && payload && typeof payload === 'object'
                && (payload.error || payload.liveRefreshFailed || res.statusCode >= 400)) {
                return { ...payload, publisherVerification: publish(details) };
            }
            return payload;
        };
        res.json = payload => json(withVerificationNotice(res, payload));
        next();
    };
}

export function withVerificationNotice(res, payload) {
    return res.finalizeVerificationNotice?.(payload) ?? payload;
}

export function retainVerificationNotice(previous, extra) {
    return previous?.publisherVerification && (!extra.done || extra.failed) && !Object.hasOwn(extra, 'publisherVerification')
        ? { publisherVerification: previous.publisherVerification } : {};
}
