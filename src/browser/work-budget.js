import { bindArticleTrace, startArticleSpan } from '../diagnostics/article-trace.js';
import { createConcurrencyLimiter, cpuCapacity, workloadConcurrency } from '../runtime/concurrency-limiter.js';

// Origin queues retain their navigation isolation and interactive priority.
// This additional budget prevents many origins starting renderers together.
const budget = createConcurrencyLimiter(workloadConcurrency('RSS_BROWSER_FETCH_CONCURRENCY', Math.min(2, cpuCapacity())));
export const withBrowserFetchBudget = (run, priority) => {
    const { active, pending } = budget.state();
    const wait = startArticleSpan('queue.wait', { queue: 'browser budget', priority, active, ahead: pending });
    const work = budget.run(bindArticleTrace(() => {
        wait?.({ outcome: 'started' });
        return run();
    }), priority);
    if (!wait) return work;
    return work.catch(error => {
        wait({ outcome: 'rejected', code: error.code });
        throw error;
    });
};
export const getBrowserFetchBudget = budget.state;
