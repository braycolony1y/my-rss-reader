import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { STATE_FILE } from './article-trace.js';

export function startArticleStateSnapshot(directory, collect, intervalMs = 15_000) {
    const file = path.join(directory, STATE_FILE);
    const temporary = file + '.tmp';
    let pending = false;
    async function sample() {
        if (pending) return;
        pending = true;
        try {
            const state = { at: Date.now(), pid: process.pid, ...await collect() };
            await mkdir(directory, { recursive: true, mode: 0o700 });
            await writeFile(temporary, JSON.stringify(state) + '\n', { mode: 0o600 });
            await rename(temporary, file);
        } catch {
            await rm(temporary, { force: true }).catch(() => {});
        } finally { pending = false; }
    }
    void sample();
    setInterval(sample, intervalMs).unref();
}
