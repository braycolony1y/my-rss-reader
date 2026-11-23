import { createConnection, createServer } from 'node:net';

// x11vnc -inetd duplicates fd 0 and uses it for both directions. Give it
// one accepted loopback socket on both fds, as inetd would.
export function openInetdSocket(signal, { timeoutMs = 5000, connect = createConnection } = {}) {
    return new Promise((resolve, reject) => {
        let client;
        let settled = false;
        const server = createServer({ pauseOnConnect: true }, peer => {
            if (settled || peer.remoteAddress !== '127.0.0.1' || peer.remotePort !== client?.localPort) {
                peer.destroy();
                return;
            }
            stopListening();
            peer.setNoDelay();
            client.setNoDelay();
            resolve({ stream: client, peer });
        });
        const stopListening = () => {
            settled = true;
            clearTimeout(timer);
            server.close();
            signal.removeEventListener('abort', abort);
        };
        const fail = error => {
            if (settled) return;
            stopListening();
            client?.destroy();
            reject(error);
        };
        const abort = () => fail(signal.reason);
        const timer = setTimeout(() => fail(new Error('Timed out opening the remote-view loopback socket')), timeoutMs);
        if (signal.aborted) return abort();
        signal.addEventListener('abort', abort, { once: true });

        server.on('error', fail);
        server.listen(0, '127.0.0.1', () => {
            if (settled) return;
            client = connect(server.address().port, '127.0.0.1');
            client.once('error', fail);
        });
    });
}
