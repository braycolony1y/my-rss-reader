import { isIPv6, SocketAddress } from 'node:net';

const GLOBAL_WINDOW_MS = 10 * 60000;
const GLOBAL_FAILURE_LIMIT = 20;

function clientKey(ip) {
    if (!isIPv6(ip)) return ip;
    const address = SocketAddress.parse(`[${ip.split('%')[0]}]:0`).address;
    if (address.startsWith('::ffff:')) return address.slice(7);
    const [head, tail] = address.split('::');
    const groups = head ? head.split(':') : [];
    if (tail !== undefined) {
        const remaining = tail ? tail.split(':') : [];
        groups.push(...Array(8 - groups.length - remaining.length).fill('0'), ...remaining);
    }
    return groups.slice(0, 4).join(':');
}

export function createLoginBackoff({ now = Date.now, maxClients = 10000 } = {}) {
    const clients = new Map();
    const devices = new Map();
    const failures = [];
    let globalBlockedUntil = 0;
    let nextSweep = 0;

    return {
        attempt(ip, checkPassword, deviceId) {
            const timestamp = now();
            const limited = until => ({ retryAfter: Math.ceil((until - timestamp) / 1000) });
            const globalCooldown = globalBlockedUntil > timestamp;
            if (globalCooldown && !deviceId) return limited(globalBlockedUntil);

            if (timestamp >= nextSweep) {
                for (const entries of [clients, devices]) {
                    for (const [key, record] of entries) {
                        if (record.forgetAt <= timestamp) entries.delete(key);
                    }
                }
                nextSweep = timestamp + 60000;
            }
            const keys = [[clients, clientKey(ip)]];
            if (deviceId) keys.push([devices, deviceId]);
            const records = keys.map(([entries, key]) => {
                const saved = entries.get(key);
                return saved?.forgetAt > timestamp ? saved : { failures: 0, blockedUntil: 0 };
            });
            let blockedUntil = Math.max(...records.map(record => record.blockedUntil));
            if (blockedUntil > timestamp) return limited(blockedUntil);
            for (const [entries, key] of keys) entries.delete(key);
            if (checkPassword()) return { accepted: true };

            keys.forEach(([entries, key], index) => {
                const record = records[index];
                record.failures++;
                if (record.failures >= 5) {
                    record.blockedUntil = timestamp + Math.min(900000, 30000 * 2 ** (record.failures - 5));
                    blockedUntil = Math.max(blockedUntil, record.blockedUntil);
                }
                record.forgetAt = timestamp + 3600000;
                entries.set(key, record);
                if (entries.size > maxClients) entries.delete(entries.keys().next().value);
            });

            if (!globalCooldown) {
                while (failures.length && failures[0] <= timestamp - GLOBAL_WINDOW_MS) failures.shift();
                failures.push(timestamp);
                if (failures.length > GLOBAL_FAILURE_LIMIT) {
                    failures.length = 0;
                    globalBlockedUntil = timestamp + GLOBAL_WINDOW_MS;
                    if (!deviceId) return limited(globalBlockedUntil);
                }
            }
            return blockedUntil > timestamp ? limited(blockedUntil) : { accepted: false };
        }
    };
}
