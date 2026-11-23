import { getCurrentArticleFetchLaneContext } from './fetch-lanes.js';
import { sourceCooldown } from './source-cooldown.js';
import { publisherVerificationError, publisherVerificationRecords, verificationTarget } from './publisher-verification.js';
import {deferPublisherVerification} from './publisher-fallbacks.js';

export function notifyReaderVerification(url, context = getCurrentArticleFetchLaneContext(), verificationUrl = url) {
    publisherVerificationRecords.record(verificationUrl, 'opencli-reader');
    context.onVerification?.({ url: verificationUrl, remoteEligible: true });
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
        context.onVerification = details => {
            if (context.lane !== 'p0') return;
            const target = verificationTarget(details.url);
            const record = publisherVerificationRecords.recent(target?.origin);
            const notice = {
                ...details,
                ...(target && { origin: target.origin }),
                remoteEligible: Boolean(target && (record || details.remoteEligible
                    || (context.remoteVerificationSupported && details.retryAt > Date.now()))),
                message: 'This site is asking for a security check. Tap “Solve it here” to complete it in the reader’s browser, or open the original article.'
            };
            res.publisherVerificationNotice = notice;
            updateProgress(context.requestId, 'verification', notice.message, { publisherVerification: notice });
        };
        res.json = payload => json(withVerificationNotice(res, payload));
        next();
    };
}

export function withVerificationNotice(res, payload) {
    return res.publisherVerificationNotice && payload && typeof payload === 'object'
        ? { ...payload, publisherVerification: res.publisherVerificationNotice } : payload;
}

export function retainVerificationNotice(previous, extra) {
    return previous?.publisherVerification && !Object.hasOwn(extra, 'publisherVerification')
        ? { publisherVerification: previous.publisherVerification } : {};
}
