import { randomBytes } from 'node:crypto';

export function remoteViewDuration(value, fallback) {
    const ms = Number(value);
    return Number.isSafeInteger(ms) && ms > 0 && ms <= 2147483647 ? ms : fallback;
}

export function createRemoteViewTickets({
    ttlMs = remoteViewDuration(process.env.RSS_REMOTE_VIEW_TICKET_MS, 30000),
    now = Date.now
} = {}) {
    const pending = new Map();

    function sweep() {
        const timestamp = now();
        for (const [ticket, data] of pending) {
            if (data.expiresAt <= timestamp) pending.delete(ticket);
        }
    }

    return {
        issue({ sessionId, requestId, viewOnly, origin, url, verificationId }) {
            sweep();
            const ticket = randomBytes(32).toString('base64url');
            const expiresAt = now() + ttlMs;
            pending.set(ticket, { sessionId, requestId, viewOnly, origin, url, verificationId, expiresAt });
            return { ticket, expiresAt };
        },
        consume(ticket, sessionId) {
            sweep();
            const data = pending.get(ticket);
            if (!data || data.sessionId !== sessionId) return null;
            pending.delete(ticket);
            return data;
        }
    };
}
