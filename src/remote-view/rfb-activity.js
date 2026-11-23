// Client message headers, including extensions advertised by the bundled noVNC.
const HEADER_BYTES = new Map([
    [0, 20], [2, 4], [3, 10], [4, 8], [5, 6], [6, 8],
    [150, 10], [248, 9], [250, 4], [251, 8], [255, 12]
]);
const MAX_CLIPBOARD_BYTES = 1024 * 1024;

export function createRfbActivityTracker() {
    let handshake = 'version';
    let needed = 12;
    let used = 0;
    let remaining = 0;
    let clipboard = false;
    let lastPointer;
    let fallback = false;
    const header = Buffer.alloc(20);

    function readHandshake() {
        if (handshake === 'version') {
            const version = header.toString('latin1', 0, 12);
            if (!/^RFB 003\.00[378]\n$/.test(version)) return false;
            // RFB 3.3 uses the server's security choice. x11vnc runs without a VNC password.
            handshake = version === 'RFB 003.003\n' ? 'init' : 'security';
        } else if (handshake === 'security') {
            if (header[0] !== 1 && header[0] !== 2) return false;
            handshake = header[0] === 1 ? 'init' : 'challenge-response';
        } else if (handshake === 'challenge-response') {
            handshake = 'init';
        } else {
            if (header[0] > 1) return false;
            handshake = null;
        }
        needed = handshake === 'challenge-response' ? 16 : 1;
        return true;
    }

    return function hasActivity(bytes) {
        if (bytes.length === 0) return false;
        if (fallback) return true;
        const outOfSync = () => (fallback = true);
        let active = false;
        for (let offset = 0; offset < bytes.length;) {
            if (remaining) {
                const size = Math.min(remaining, bytes.length - offset);
                remaining -= size;
                offset += size;
                if (!remaining && clipboard) active = true;
                continue;
            }
            if (!handshake && !used) {
                needed = HEADER_BYTES.get(bytes[offset]);
                if (!needed) return outOfSync();
            }
            const size = Math.min(needed - used, bytes.length - offset);
            bytes.copy(header, used, offset, offset + size);
            used += size;
            offset += size;
            if (used < needed) break;

            if (handshake) {
                if (!readHandshake()) return outOfSync();
                used = 0;
                continue;
            }
            const type = header[0];
            if (type === 5 && needed === 6 && (header[1] & 0x80)) {
                needed = 7;
                continue;
            }
            used = 0;
            clipboard = type === 6;
            switch (type) {
                case 2:
                    remaining = 4 * header.readUInt16BE(2);
                    break;
                case 4:
                    active = true;
                    break;
                case 5: {
                    const buttons = (header[1] & 0x7f) | (needed === 7 ? header[6] << 7 : 0);
                    const position = header.readUInt32BE(2);
                    if (!lastPointer || lastPointer.buttons !== buttons || lastPointer.position !== position) active = true;
                    lastPointer = { buttons, position };
                    break;
                }
                case 6:
                    remaining = Math.abs(header.readInt32BE(4));
                    if (remaining > MAX_CLIPBOARD_BYTES) return outOfSync();
                    if (!remaining) active = true;
                    break;
                case 248:
                    remaining = header[8];
                    break;
                case 251:
                    remaining = 16 * header[6];
                    break;
                case 255:
                    if (header[1] !== 0) return outOfSync();
                    active = true;
                    break;
            }
        }
        return active;
    };
}
