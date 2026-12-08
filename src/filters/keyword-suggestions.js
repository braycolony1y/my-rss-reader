import { plainBlockedText, normalizeBlockedText } from './content-filter.js';
import VietnameseText from '../../public/js/vietnamese-text.cjs';
import { VI_GENERIC_UNITS, VI_NAME_UNITS, VI_TOPIC_UNITS } from './vietnamese-keywords.js';

// Score complete terms and names by weighted occurrence and recent document frequency.

export const SUGGESTION_LIMIT = 8;
export const IDF_WINDOW_MS = 14 * 86400000;
export const IDF_REFRESH_MS = 30 * 60000;
const MAX_IDF_DOCS = 40000;
const FIELD_WEIGHTS = { title: 3, member: 2, snippet: 0.6 };

const VI_DIACRITICS = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;
const DISTINGUISHING_VI_LETTERS = /[ạảấầậẩẫăằắặẳẵẹẻẽếềệểễỉịĩọỏốồộổỗơờớợởỡụủưừứựửữỳỵỷỹđ]/i;

const wordSet = text => new Set(text.split(/\s+/).filter(Boolean));

const VI_STOP = wordSet(`
và của là có được cho các những một này đó trong với để khi đã sẽ đang không cũng như từ về tại theo sau trước
hơn rất nhiều vẫn lại ra vào lên xuống mà nên thì hay hoặc nhưng nếu vì bởi do còn đều chỉ cả mọi mỗi
đây kia ấy nào gì ai đâu sao thế vậy bị bằng qua tới đến trên dưới giữa ngoài phải cần muốn sau khi
tuy song mới cùng nữa luôn đã từng sắp vừa thêm hết đủ khá quá lắm
anh chị em ông bà tôi chúng họ mình
biết nói rằng cho rằng thấy cho
năm tháng ngày tuần hôm nay qua mai sáng chiều tối đêm giờ phút
người việc điều cái chiếc con bên phía
hơn kém tới đây
`);

const VI_GENERIC = wordSet(`
thông tin tin tức mới nhất video clip ảnh hình bài viết đọc xem tiếp chi tiết cập nhật báo cáo thời gian
vấn đề trường hợp hoạt động công việc kết quả tình hình tình trạng nội dung phát biểu chia sẻ
`);

const EN_STOP = wordSet(`
the a an and or but if then than so of to in on at by for with from into onto over under about after before
between through during without within against among amid is are was were be been being am do does did done
has have had having will would shall should can could may might must not no nor yes it its this that these
those he she they we you i me him her them us his hers their our your my who whom whose which what when
where why how all any both each few more most other some such only own same too very just also as up out
off down again further once here there while because until upon per via vs ahead
says said say saying report reports reported reporting new news first last year years week weeks day days
today tonight yesterday tomorrow latest live update updates breaking video photos photo watch read more
one two three four five six seven eight nine ten get gets got make makes made take takes took back set
now still even much many like back around against next top best after
`);

const NAME_CONNECTORS = wordSet('of de van von bin al el da di du la le del the');
const VI_SURNAMES = wordSet('nguyễn trần lê phạm hoàng huỳnh phan vũ võ đặng bùi đỗ hồ ngô dương lý trương đinh lương đoàn tống');
const VI_MIDDLE_NAMES = wordSet('văn thị');
const VI_NAME_PREFIXES = wordSet('tp p q ts ths pgs gs cp tnhh tm sx sn ubnd hcm');
const VI_INSTITUTION_PREFIXES = wordSet('bộ ban cục sở vụ viện trường');
const MODEL_VARIANTS = wordSet('air mini pro max plus ultra fold flip lite duo watch');
const VI_MIXED_TOPICS = wordSet('robot smartphone tablet laptop bitcoin ethereum diesel');
const CITY_ABBREVIATIONS = new Set(['tp.hcm', 'tp hcm', 'tphcm']);
const VI_PUBLISHER_LABELS = new Set([
    'infographic', 'video', 'clip', 'reuters', 'vnexpress', 'vietnamnet', 'dantri', 'baodautu',
    'mekong asean', 'vnbusiness', 'vnreview', 'vietnambiz', 'vtv',
]);
const UNACCENTED_VI_SYLLABLE = /^(?:ngh|ng|nh|ch|gh|gi|kh|ph|qu|th|tr|[bcdghklmnpqrstvx])?[aeiouy]+(?:ch|ng|nh|[cmnpt])?$/;
const MAX_VI_SYLLABLES = 5;
const VI_UNITS = new Map();
for (const [terms, kind] of [[VI_GENERIC_UNITS, 'generic'], [VI_TOPIC_UNITS, 'phrase'], [VI_NAME_UNITS, 'name']]) {
    for (const term of terms) {
        const key = VietnameseText.canonicalizeNfc(term);
        const words = key.split(' ');
        const choices = VI_UNITS.get(words[0]) || [];
        choices.push({ term: key, words, kind });
        VI_UNITS.set(words[0], choices);
    }
}
for (const choices of VI_UNITS.values()) choices.sort((a, b) => b.words.length - a.words.length);

// Phrases made only of generic news words that survive token-level stopping.
const GENERIC_PHRASES = new Set([
    'tin tức', 'thông tin', 'mới nhất', 'cập nhật', 'breaking news', 'press release', 'full story', 'infographic',
]);

const SEGMENT_BREAK = /[,:;!?"“”„()[\]{}|–—…•·]|\.(?=\s|$)|\s[-/]\s|\s+['‘’]|['‘’]\s|\s+(?=\d+\.\d)|\b(?:[a-z0-9-]+\.)+(?:com|net|org|vn|edu)(?![\p{L}\p{N}.])/iu;
const TOKEN = /[\p{L}\p{N}]+(?:[-'’][\p{L}\p{N}]+)*/gu;
const SUGGESTION_TOKEN = new RegExp(`\\btp\\.hcm\\b|${TOKEN.source}`, 'giu');
const indexTokens = text => (text.match(TOKEN) || []).map(word => word.replace(/['’]s$/i, ''));

function tokenizeSegments(text) {
    const segments = [];
    for (const raw of text.split(SEGMENT_BREAK)) {
        let tokens = [];
        let end = 0;
        for (const match of raw.matchAll(SUGGESTION_TOKEN)) {
            // A slash, period or other intervening character cannot become a space in a filter.
            if (tokens.length && raw.slice(end, match.index) !== ' ') {
                segments.push(tokens);
                tokens = [];
            }
            const surface = match[0].replace(/['’]s$/i, '');
            tokens.push({ surface, key: VietnameseText.canonicalizeNfc(surface.toLowerCase()), possessive: surface !== match[0] });
            end = match.index + match[0].length;
        }
        if (tokens.length) segments.push(tokens);
    }
    return segments;
}

const isNumeric = key => /^\p{N}+$/u.test(key);
const hasDigit = key => /\p{N}/u.test(key);
const isStop = key => VI_STOP.has(key) || EN_STOP.has(key) || VI_GENERIC.has(key);
// Capitalised: initial uppercase letter, or an internal capital (iPhone, VinFast).
const isCapitalised = surface => /^\p{Lu}/u.test(surface) || /^\p{Ll}+\p{Lu}/u.test(surface);
const isAcronym = surface => surface.length >= 2 && surface === surface.toUpperCase() && /\p{Lu}/u.test(surface);
const edgeOk = token => token.key.length > 1 && !isStop(token.key) && !isNumeric(token.key);

function bump(map, key, weight, kind, words) {
    const entry = map.get(key);
    if (entry) entry.tf += weight;
    else map.set(key, { phrase: key, tf: weight, kind, words });
}

function collectEnglishCandidates(tokens, emit) {
    const capitalised = tokens.filter(t => isCapitalised(t.surface)).length;
    // English headlines in Title Case capitalise nearly everything, so capital runs carry no signal there.
    const titleCase = tokens.length >= 4 && capitalised / tokens.length > 0.6;

    // Capitalised name runs (people, brands, clubs, places), optionally followed by a number (Galaxy S25, Euro 2028).
    if (!titleCase) {
        let i = 0;
        while (i < tokens.length) {
            const first = tokens[i];
            const startsRun = isCapitalised(first.surface) && !isNumeric(first.key) && !(isStop(first.key) && !isAcronym(first.surface));
            if (!startsRun) { i++; continue; }
            let j = i + 1;
            while (j < tokens.length && !tokens[j - 1].possessive) {
                const t = tokens[j];
                if (isCapitalised(t.surface) && !isStop(t.key)) { j++; continue; }
                if (isNumeric(t.key) && t.key.length <= 4) { j++; continue; }
                if (NAME_CONNECTORS.has(t.key) && j + 1 < tokens.length && isCapitalised(tokens[j + 1].surface)) { j += 2; continue; }
                break;
            }
            const run = tokens.slice(i, j);
            // A single sentence-initial capital is ordinary grammar, not a name.
            const sentenceInitialSingle = i === 0 && run.length === 1 && !isAcronym(first.surface) && !/\p{Lu}.*\p{Lu}/u.test(first.surface);
            if (run.length <= 5 && !sentenceInitialSingle && edgeOk(run[0])) {
                const key = run.map(t => t.key).join(' ');
                emit(key, 'name', run.length);
                // Long runs also offer their two-word parts as broader options.
                if (run.length > 3) {
                    for (let a = 0; a + 2 <= run.length; a++) {
                        const part = run.slice(a, a + 2);
                        if (edgeOk(part[0]) && edgeOk(part[1])) emit(part.map(t => t.key).join(' '), 'name', 2);
                    }
                }
            }
            i = j;
        }
    }

    // English words already have space boundaries.
    for (let n = 1; n <= 3; n++) {
        for (let i = 0; i + n <= tokens.length; i++) {
            const gram = tokens.slice(i, i + n);
            if (!edgeOk(gram[0]) || !edgeOk(gram[n - 1])) continue;
            if (gram.slice(1, -1).some(t => isStop(t.key) && !NAME_CONNECTORS.has(t.key))) continue;
            if (gram.some(t => t.key.length > 30)) continue;
            const joined = gram.map(t => t.key).join(' ');
            if (GENERIC_PHRASES.has(joined)) continue;
            if (n === 1) {
                const t = gram[0];
                const proper = isCapitalised(t.surface) && !(i === 0 && !isAcronym(t.surface)) || isAcronym(t.surface);
                if (t.key.length < 4 && !isAcronym(t.surface)) continue;
                if (hasDigit(t.key) && !proper) continue;
                emit(joined, proper ? 'name' : 'word', 1);
            } else {
                if (gram.some(t => isNumeric(t.key))) continue;
                if (gram.some(t => t.key.length < 3 && (n === 2 || !NAME_CONNECTORS.has(t.key)))) continue;
                emit(joined, 'phrase', n);
            }
        }
    }
}

function dictionaryUnit(tokens, i) {
    return VI_UNITS.get(tokens[i].key)?.find(({ words }) => words.every((word, j) => tokens[i + j]?.key === word));
}

const isVietnameseNameBoundary = key => VI_PUBLISHER_LABELS.has(key) || VI_NAME_PREFIXES.has(key) || key === 'séc';
const looksVietnamese = key => VI_DIACRITICS.test(key) || UNACCENTED_VI_SYLLABLE.test(key);

function vietnameseNameEnd(tokens, start) {
    const first = tokens[start];
    if (!isCapitalised(first.surface) || first.key.length < 2 || isNumeric(first.key) ||
        (isStop(first.key) && !VI_SURNAMES.has(first.key))) return start;
    let end = start + 1;
    while (end < tokens.length) {
        const next = tokens[end];
        // A title or institution can begin its own unit immediately after a name.
        if (dictionaryUnit(tokens, end) || isVietnameseNameBoundary(next.key) || tokens[end - 1].possessive) break;
        if (!isCapitalised(next.surface) || isNumeric(next.key)) break;
        end++;
    }
    if (!tokens.slice(start, end).some(token => VI_DIACRITICS.test(token.key))) {
        while (end < tokens.length && (
            MODEL_VARIANTS.has(tokens[end].key) || /^\d{1,4}[a-z]?$/.test(tokens[end].key)
        )) end++;
    }
    return end;
}

// Use exact tokens for segmentation evidence. The filter's substring count
// serves a different purpose: estimating how many articles the filter could hide.
const TOKEN_INTERIOR = /[\p{L}\p{N}'’-]/u;

function tokenPhraseOffset(doc, phrase) {
    let offset = doc.indexOf(phrase);
    while (offset !== -1) {
        if (!TOKEN_INTERIOR.test(doc[offset - 1] || '') && !TOKEN_INTERIOR.test(doc[offset + phrase.length] || '')) return offset;
        offset = doc.indexOf(phrase, offset + 1);
    }
    return -1;
}

function pairAssociates(index, left, right) {
    const first = index.postings.get(left);
    const second = index.postings.get(right);
    if (!first || !second || first.length < 4 || second.length < 4) return false;
    const phrase = left + ' ' + right;
    const leftContexts = new Set();
    const rightContexts = new Set();
    for (const list of [first, second]) {
        const sample = Math.min(list.length, 24);
        const required = Math.max(4, Math.ceil(sample * 0.7));
        let hits = 0;
        for (let i = 0; i < sample && hits + sample - i >= required; i++) {
            const doc = index.docs[list[Math.floor(i * list.length / sample)]];
            const at = tokenPhraseOffset(doc, phrase);
            if (at === -1) continue;
            hits++;
            if (leftContexts.size < 2) {
                leftContexts.add(doc.slice(Math.max(0, at - 24), at).trimEnd().split(' ').at(-1) || '');
            }
            if (rightContexts.size < 2) {
                rightContexts.add(doc.slice(at + phrase.length, at + phrase.length + 24).trimStart().split(' ')[0]);
            }
        }
        if (hits < required) return false;
    }
    return leftContexts.size >= 2 && rightContexts.size >= 2;
}

const canLearnSyllable = token => token && /^[\p{L}]+$/u.test(token.key) &&
    !isStop(token.key) && !isCapitalised(token.surface);

function collectVietnameseCandidates(tokens, emit, associates) {
    let i = 0;
    while (i < tokens.length) {
        const { key, surface } = tokens[i];
        const unit = dictionaryUnit(tokens, i);
        if (unit) {
            if (unit.kind !== 'generic') emit(unit.term, unit.kind, unit.words.length);
            i += unit.words.length;
            continue;
        }
        if (isVietnameseNameBoundary(key)) {
            i++;
            continue;
        }
        const end = vietnameseNameEnd(tokens, i);
        if (end > i + 1) {
            const length = end - i;
            const incompletePerson = length === 2 && VI_SURNAMES.has(key) && VI_MIDDLE_NAMES.has(tokens[i + 1].key);
            const incompleteInstitution = length === 2 && VI_INSTITUTION_PREFIXES.has(key) &&
                looksVietnamese(tokens[i + 1].key) && tokens[end] && looksVietnamese(tokens[end].key) && !isStop(tokens[end].key);
            if (length <= MAX_VI_SYLLABLES && !incompletePerson && !incompleteInstitution) {
                emit(tokens.slice(i, end).map(token => token.key).join(' '), 'name', length);
            }
            i = end;
            continue;
        }
        if (VI_MIXED_TOPICS.has(key) || (end > i && !VI_DIACRITICS.test(key) &&
            (isAcronym(surface) || (key.length >= 4 && !UNACCENTED_VI_SYLLABLE.test(key))))) {
            emit(key, end > i ? 'name' : 'word', 1);
        } else if (canLearnSyllable(tokens[i])) {
            let end = i + 1;
            while (end < tokens.length && canLearnSyllable(tokens[end]) && !dictionaryUnit(tokens, end) &&
                (VI_DIACRITICS.test(tokens[end - 1].key) || VI_DIACRITICS.test(tokens[end].key)) &&
                associates(tokens[end - 1].key, tokens[end].key)) end++;
            const length = end - i;
            if (length > 1 && length <= MAX_VI_SYLLABLES) {
                emit(tokens.slice(i, end).map(token => token.key).join(' '), 'phrase', length);
            }
            i = end;
            continue;
        }
        i++;
    }
}

function collectCandidates(plain, weight, map, associates) {
    const normalized = VietnameseText.canonicalizeNfc(plain.toLowerCase());
    const vietnameseField = DISTINGUISHING_VI_LETTERS.test(plain);
    const emit = (phrase, kind, words) => {
        // Possessive stripping still permits 'Tesla' in "Tesla's". Rejoining
        // tokens can only suggest a phrase if that phrase actually occurs.
        if (vietnameseField && (VI_PUBLISHER_LABELS.has(phrase) || VI_NAME_PREFIXES.has(phrase))) return;
        if (normalized.includes(phrase)) bump(map, phrase, weight, kind, words);
    };
    for (const tokens of tokenizeSegments(plain)) {
        if (vietnameseField && tokens.length <= 2 && VI_PUBLISHER_LABELS.has(tokens.map(t => t.key).join(' '))) continue;
        if (tokens.some(({ key }) => DISTINGUISHING_VI_LETTERS.test(key) ||
            (VI_DIACRITICS.test(key) && (isStop(key) || VI_UNITS.has(key))) || key === 'tp.hcm') ||
            (vietnameseField && tokens.some(({ key }) => VI_DIACRITICS.test(key)))) {
            collectVietnameseCandidates(tokens, emit, associates);
        } else {
            collectEnglishCandidates(tokens, emit);
        }
    }
}

// ---- inverse document frequency over recent articles ----------------------

function snippetOf(article) {
    const text = article?.contentSnippet || article?.description || article?.summary || article?.excerpt || article?.content || '';
    const plain = plainBlockedText(text);
    if (plain.length <= 500 || plain[500] === ' ') return plain.slice(0, 500);
    const prefix = plain.slice(0, 500);
    return prefix.slice(0, Math.max(0, prefix.lastIndexOf(' ')));
}

function articleTime(article) {
    const value = Date.parse(article?.pubDate || article?.date || article?.createDate || '');
    return Number.isFinite(value) ? value : NaN;
}

// The route consumes the same index builder in batches so cold and refresh
// requests yield to the server while indexing the corpus.
function* indexBatches(articles, { now = Date.now(), windowMs = IDF_WINDOW_MS, maxDocs = MAX_IDF_DOCS } = {}) {
    const rows = [];
    let visited = 0;
    for (const article of articles || []) {
        if (++visited % 64 === 0) yield;
        const at = articleTime(article);
        if (!Number.isFinite(at) || now - at > windowMs || at - now > 86400000) continue;
        rows.push({ at, article });
    }
    rows.sort((a, b) => b.at - a.at);
    const docs = [];
    const postings = new Map();
    for (const { article } of rows.slice(0, maxDocs)) {
        const text = normalizeBlockedText(`${article.title || ''} . ${snippetOf(article)}`);
        const id = docs.length;
        docs.push(text);
        for (const token of new Set(indexTokens(text))) {
            const list = postings.get(token);
            if (list) list.push(id); else postings.set(token, [id]);
        }
        if (docs.length % 64 === 0) yield;
    }
    return { builtAt: now, docs, postings, size: docs.length };
}

export function buildIdfIndex(articles, options) {
    const batches = indexBatches(articles, options);
    let result;
    do { result = batches.next(); } while (!result.done);
    return result.value;
}

async function buildIdfIndexYielding(articles, now) {
    const batches = indexBatches(articles, { now });
    let deadline = performance.now() + 8;
    for (;;) {
        const result = batches.next();
        if (result.done) return result.value;
        if (performance.now() >= deadline) {
            await new Promise(resolve => setImmediate(resolve));
            deadline = performance.now() + 8;
        }
    }
}

// Documents containing the phrase (substring, matching how Content filters match).
export function documentFrequency(index, phrase, stopAfter = Infinity) {
    const tokens = indexTokens(phrase);
    if (!tokens.length || !index?.size) return 0;
    let rarest = null;
    for (const token of tokens) {
        const list = index.postings.get(token);
        if (!list) return 0;
        if (!rarest || list.length < rarest.length) rarest = list;
    }
    if (tokens.length === 1 && !/\s/.test(phrase)) return rarest.length;
    let count = 0;
    for (const id of rarest) {
        if (index.docs[id].includes(phrase) && ++count > stopAfter) break;
    }
    return count;
}

export function inverseDocumentFrequency(index, phrase) {
    const size = index?.size || 0;
    return Math.log((size + 1) / (documentFrequency(index, phrase) + 1));
}

// ---- suggestion ------------------------------------------------------------

// Longer names are specific; plain 3-syllable runs of ordinary words are only mildly better than 2.
function lengthBoost(candidate) {
    if (candidate.kind === 'name') return candidate.words > 1 ? 1.4 : 1;
    return candidate.words === 2 ? 1.3 : candidate.words === 3 ? 1.1 : 1;
}

// True when every token of `small` occurs in `big`.
function covers(big, small) {
    const tokens = new Set(big.split(' '));
    return small.split(' ').every(token => tokens.has(token));
}

// Two phrases overlap when one covers the other or they share two or more words.
function overlaps(a, b) {
    if (CITY_ABBREVIATIONS.has(a) && CITY_ABBREVIATIONS.has(b)) return true;
    if (covers(a, b) || covers(b, a)) return true;
    const tokens = new Set(a.split(' '));
    return b.split(' ').filter(token => tokens.has(token)).length >= 2;
}

export function suggestKeywords({
    title = '', snippet = '', memberTitles = [], blockedKeywords = [], index = null,
    limit = SUGGESTION_LIMIT, fieldsArePlain = false,
} = {}) {
    const map = new Map();
    // Association checks are optional and local to one request. Prefer the lead
    // when using this budget so a long list of members cannot crowd it out.
    const pairs = new Map();
    const associates = (left, right) => {
        if (!index?.size) return false;
        const key = left + ' ' + right;
        if (!pairs.has(key)) {
            if (pairs.size >= 48) return false;
            pairs.set(key, pairAssociates(index, left, right));
        }
        return pairs.get(key);
    };
    const collect = (text, weight) => {
        collectCandidates(fieldsArePlain ? text : plainBlockedText(text), weight, map, associates);
    };
    collect(title, FIELD_WEIGHTS.title);
    for (const member of memberTitles) collect(member, FIELD_WEIGHTS.member);
    collect(snippet, FIELD_WEIGHTS.snippet);

    const blocked = (blockedKeywords || []).map(value => normalizeBlockedText(value)).filter(Boolean);
    const size = index?.size || 0;
    const commonLimit = size >= 50 ? size * 0.04 : Infinity;
    const scored = [];
    for (const candidate of map.values()) {
        const phrase = candidate.phrase;
        // Already covered by an existing filter entry (equal to it, or contains it).
        if (blocked.some(entry => phrase.includes(entry))) continue;
        const df = index ? documentFrequency(index, phrase, commonLimit) : 0;
        // Too common to be a useful filter.
        if (df > commonLimit) continue;
        // Rare-in-corpus phrases that only appear once in a single field add little but stay eligible.
        const idf = index ? Math.log((size + 1) / (df + 1)) + 0.5 : 1;
        const boost = lengthBoost(candidate);
        scored.push({ ...candidate, df, score: candidate.tf * idf * boost });
    }
    scored.sort((a, b) => b.score - a.score || b.words - a.words || a.phrase.localeCompare(b.phrase));

    // Deduplicate overlapping phrases, preferring the longer one when it scores close.
    const picked = [];
    for (const candidate of scored) {
        let skip = false;
        for (let i = 0; i < picked.length; i++) {
            const other = picked[i];
            if (other.phrase === candidate.phrase) { skip = true; break; }
            if (covers(other.phrase, candidate.phrase) || (!covers(candidate.phrase, other.phrase) && overlaps(candidate.phrase, other.phrase))) { skip = true; break; }
            if (covers(candidate.phrase, other.phrase)) {
                if (candidate.score >= other.score * 0.7) { picked[i] = candidate; }
                skip = true; break;
            }
        }
        if (!skip) picked.push(candidate);
    }
    // A replacement may now duplicate an earlier longer entry; keep the first of any overlap.
    const final = [];
    for (const candidate of picked.sort((a, b) => b.score - a.score)) {
        if (final.some(other => overlaps(other.phrase, candidate.phrase))) continue;
        final.push(candidate);
    }
    return final.slice(0, Math.max(1, Math.min(SUGGESTION_LIMIT, limit))).map(c => ({
        keyword: c.phrase,
        kind: c.kind,
        score: Math.round(c.score * 100) / 100,
        matches: c.df,
    }));
}

// ---- cached index ----------------------------------------------------------

export function createIdfProvider({ loadArticles, refreshMs = IDF_REFRESH_MS, now = Date.now } = {}) {
    let cached = null;
    let building = null;
    return async function getIndex() {
        const time = now();
        if (cached && time - cached.builtAt < refreshMs) return cached;
        if (!building) {
            building = (async () => {
                try {
                    const articles = await loadArticles();
                    cached = await buildIdfIndexYielding(articles, now());
                }
                finally { building = null; }
                return cached;
            })();
        }
        try { return await building; } catch (error) { if (cached) return cached; throw error; }
    };
}

// Text used to describe one story: the title, snippet and member titles of a cluster or article.
export function suggestionInputFor(article) {
    const members = Array.isArray(article?.relatedArticles) ? article.relatedArticles : [];
    return {
        title: plainBlockedText(article?.title),
        snippet: snippetOf(article),
        memberTitles: members.map(member => plainBlockedText(member?.title)).filter(Boolean).slice(0, 30),
        // These fields already went through the same HTML decoding as the filter.
        fieldsArePlain: true,
    };
}
