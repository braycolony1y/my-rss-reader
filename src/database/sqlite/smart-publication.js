import { createYielder } from '../../utils/yield-budget.js';
import { recordLoopStage } from '../../observability/loop-gap.js';

const MAX_ROWS = 128;
const MAX_CHARS = 256 * 1024;

// Keep a large serialized array off the HTTP thread's JSON.parse path and
// send complete entries to the writer in small transactions.
export async function* smartArrayBatches(json) {
    let started = performance.now();
    if (typeof json !== 'string') throw TypeError('Expected a serialized Smart array');
    const text = json.trim();
    if (text[0] !== '[' || text.at(-1) !== ']') throw TypeError('Expected a serialized Smart array');
    const yielder = createYielder({ budgetMs: 12 });
    let start = 1, depth = 0, count = 0, quoted = false;
    for (let index = 1; index < text.length - 1; index++) {
        const character = text[index];
        if (quoted) {
            if (character === '\\') index++;
            else if (character === '"') quoted = false;
        } else if (character === '"') quoted = true;
        else if (character === '[' || character === '{') depth++;
        else if (character === ']' || character === '}') depth--;
        else if (character === ',' && depth === 0 && (++count >= MAX_ROWS || index - start >= MAX_CHARS)) {
            const batch = `[${text.slice(start, index)}]`;
            recordLoopStage('smart.stage-batch-split', started);
            yield batch;
            started = performance.now();
            start = index + 1;
            count = 0;
        }
        if (index % 16384 === 0) {
            const pause = yielder.maybeYield('splitSmartPublication');
            if (pause) {
                recordLoopStage('smart.stage-batch-split', started);
                await pause;
                started = performance.now();
            }
        }
    }
    if (start > 1 && !text.slice(start, -1).trim()) throw SyntaxError('Missing Smart array entry');
    if (start === 1 && !text.slice(1, -1).trim()) return;
    const batch = `[${text.slice(start, -1)}]`;
    recordLoopStage('smart.stage-batch-split', started);
    yield batch;
}
