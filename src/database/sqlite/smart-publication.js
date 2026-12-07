import { createYielder } from '../../utils/yield-budget.js';

const MAX_ROWS = 128;
const MAX_CHARS = 256 * 1024;

// Keep a large serialized array off the HTTP thread's JSON.parse path and
// send complete entries to the writer in small transactions.
export async function* smartArrayBatches(json) {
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
            yield `[${text.slice(start, index)}]`;
            start = index + 1;
            count = 0;
        }
        if (index % 16384 === 0) {
            const pause = yielder.maybeYield('splitSmartPublication');
            if (pause) await pause;
        }
    }
    if (start > 1 && !text.slice(start, -1).trim()) throw SyntaxError('Missing Smart array entry');
    if (start === 1 && !text.slice(1, -1).trim()) return;
    yield `[${text.slice(start, -1)}]`;
}
