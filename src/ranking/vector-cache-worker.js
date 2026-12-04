import { once } from 'node:events';
import { parentPort } from 'node:worker_threads';
import { loadIncrementalEmbeddingSubset } from '../smart/embeddings/incremental-cache.js';

parentPort.on('message', async message => {
  if (message.type !== 'load') return;
  let batch = [];
  async function sendBatch() {
    const ack = once(parentPort, 'message');
    parentPort.postMessage({ batch });
    batch = [];
    await ack;
  }
  try {
    await loadIncrementalEmbeddingSubset(message.file, message.keys, async entries => {
      for (const key of Object.keys(entries)) {
        batch.push([key, entries[key]]);
        delete entries[key];
        if (batch.length === 128) await sendBatch();
      }
    });
    if (batch.length) await sendBatch();
    parentPort.postMessage({ done: true });
  } catch (error) {
    if (batch.length) await sendBatch();
    parentPort.postMessage({ error: { message: error.message, code: error.code } });
  }
});
