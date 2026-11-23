import { WebSocketServer } from 'ws';
import { requestProtocol } from '../auth/session.js';

export const REMOTE_VIEW_WS_PATH = '/api/remote-view/ws';

export function createRemoteViewOriginCheck({ allowedOrigins = [], trustProxy } = {}) {
    const origins = new Set((typeof allowedOrigins === 'string' ? allowedOrigins.split(',') : allowedOrigins)
        .map(value => value.trim()).filter(Boolean));
    origins.delete('null');
    return req => {
        const origin = req.headers.origin;
        if (typeof origin !== 'string') return false;
        if (origins.has(origin)) return true;
        const host = req.headers.host;
        if (typeof host !== 'string' || !/^[\w.:[\]-]+$/.test(host)) return false;
        try {
            return origin === new URL(`${requestProtocol(req, trustProxy)}://${host}`).origin;
        } catch {
            return false;
        }
    };
}

export function createRemoteViewUpgrade({
    auth, tickets, bridge, allowedOrigins, trustProxy, enabled, verification
}) {
    const allowed = createRemoteViewOriginCheck({ allowedOrigins, trustProxy });
    const wss = new WebSocketServer({
        noServer: true,
        perMessageDeflate: false,
        maxPayload: 256 * 1024,
        handleProtocols: protocols => protocols.has('binary') ? 'binary' : false
    });

    function reject(socket, status) {
        if (!socket.destroyed) {
            socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
        }
    }

    return (req, socket, head) => {
        const [path, query] = (req.url || '').split('?', 2);
        if (path !== REMOTE_VIEW_WS_PATH) return socket.destroy();
        socket.on('error', () => socket.destroy());
        if (!enabled) return reject(socket, '404 Not Found');
        if (!allowed(req)) return reject(socket, '403 Forbidden');
        const session = auth.verify(req);
        if (!session) return reject(socket, '401 Unauthorized');
        const ticket = tickets.consume(new URLSearchParams(query).get('ticket'), session.sessionId);
        const verificationSession = ticket && verification.canAttach(ticket);
        if (!verificationSession) return reject(socket, '403 Forbidden');

        // ws validates the RFC 6455 handshake before starting the child.
        wss.handleUpgrade(req, socket, head, ws => {
            ws.once('close', auth.onRevocation(session, () => ws.terminate()));
            verification.attach(ws, ticket, bridge, verificationSession);
        });
    };
}
