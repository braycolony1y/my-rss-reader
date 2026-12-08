import { Worker } from 'node:worker_threads';
import { setImmediate } from 'node:timers/promises';
import { boundedWorkerOptions } from '../observability/memory-budget.js';
import { measureLoopStage } from '../observability/loop-gap.js';

let tail = Promise.resolve();

async function request(file, keys, importEntry) {
  const worker = new Worker(new URL('./vector-cache-worker.js', import.meta.url), boundedWorkerOptions(384));
  try {
    await new Promise((resolve, reject) => {
      const finish = error => {
        worker.off('message', receive);
        worker.off('error', finish);
        worker.off('exit', exit);
        if (error) reject(error);
        else resolve();
      };
      const exit = code => finish(Error(`Ranking vector reader exited (${code})`));
      const receive = async message => {
        if (message.error) {
          finish(Object.assign(Error(message.error.message), message.error));
        } else if (message.done) {
          finish();
        } else {
          try {
            measureLoopStage('smart.vector-warm-receive', () => {
              for (const [key, encoded] of message.batch) importEntry(key, encoded);
            });
            // Keep worker delivery and decoding bounded even when disk is fast.
            await setImmediate();
            worker.postMessage({ type: 'ack' });
          } catch (error) {
            finish(error);
          }
        }
      };
      worker.on('message', receive);
      worker.once('error', finish);
      worker.once('exit', exit);
      try { worker.postMessage({ type: 'load', file, keys }); }
      catch (error) { finish(error); }
    });
  } finally {
    // This read-only worker can release its parsed manifest and heap at the
    // end of the load. The shared ranking store owns the decoded vectors.
    await worker.terminate();
  }
}

export function loadRankingVectorSubset(file, keys, importEntry) {
  const job = tail.then(() => request(file, keys, importEntry));
  tail = job.catch(() => {});
  return job;
}
