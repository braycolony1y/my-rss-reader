import { Worker } from 'node:worker_threads';
import { setImmediate } from 'node:timers/promises';
import { boundedWorkerOptions } from '../observability/memory-budget.js';

let reader;
let tail = Promise.resolve();

function getReader() {
  if (reader) return reader;
  const worker = new Worker(new URL('./vector-cache-worker.js', import.meta.url), boundedWorkerOptions(384));
  const release = () => { if (reader === worker) reader = null; };
  worker.on('error', release);
  worker.once('exit', release);
  reader = worker;
  return worker;
}

function request(file, keys, importEntry) {
  const worker = getReader();
  worker.ref();
  return new Promise((resolve, reject) => {
    const finish = error => {
      worker.off('message', receive);
      worker.off('error', finish);
      worker.off('exit', exit);
      worker.unref();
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
          for (const [key, encoded] of message.batch) importEntry(key, encoded);
          // Keep worker delivery and decoding bounded even when disk is fast.
          await setImmediate();
          worker.postMessage({ type: 'ack' });
        } catch (error) {
          if (reader === worker) reader = null;
          worker.terminate();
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
}

export function loadRankingVectorSubset(file, keys, importEntry) {
  const job = tail.then(() => request(file, keys, importEntry));
  tail = job.catch(() => {});
  return job;
}
