#!/usr/bin/env node
import { appendFileSync, writeSync } from 'node:fs';

if (process.argv.includes('-inetd')) {
    if (process.env.FAKE_X11VNC_LOG) {
        appendFileSync(process.env.FAKE_X11VNC_LOG, JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }) + '\n');
    }
    // Mimic x11vnc using fd 0 for both reads and writes.
    process.stdin.on('data', bytes => writeSync(0, bytes));
    if (process.env.FAKE_X11VNC_IGNORE_TERM === '1') {
        process.on('SIGTERM', () => {});
        setInterval(() => {}, 1000);
    }
    process.stdout.write('RFB 003.008\n');
}
