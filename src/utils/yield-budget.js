import { performance } from 'node:perf_hooks';
import { setImmediate } from 'node:timers/promises';

export function createYielder({ budgetMs = 50 } = {}) {
  let started = performance.now();
  let longest = { label: null, ms: 0 };

  function observe(label, now = performance.now()) {
    const ms = now - started;
    if (ms > longest.ms) longest = { label, ms };
    return ms;
  }

  return {
    get longest() { return longest; },
    reset() { started = performance.now(); },
    observe,
    // Return a promise only when yielding. Awaiting at every checkpoint would
    // queue a microtask per item without giving I/O a turn.
    maybeYield(label, force = false) {
      const now = performance.now();
      if (force || now - started >= budgetMs) {
        observe(label, now);
        return setImmediate().then(() => { started = performance.now(); });
      }
    }
  };
}

export async function runYielding(steps, yielder = createYielder()) {
  let step = steps.next();
  while (!step.done) {
    const pause = yielder.maybeYield(step.value);
    if (pause) await pause;
    step = steps.next();
  }
  return step.value;
}

export function runSynchronously(steps) {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}
