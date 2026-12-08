// Loaded as a classic script in the Reader bundle and as CommonJS on the server.
const ReaderVietnameseText = (() => {
    const tones = ['', '\u0300', '\u0301', '\u0309', '\u0303', '\u0323'];
    const vowels = 'aăâeêioôơuưy';
    const forms = new Map();
    const vowelClass = new Uint8Array(0x1f00);
    let toned = '';
    for (const vowel of vowels) {
        const letters = tones.map(mark => (vowel + mark).normalize('NFC'));
        forms.set(vowel, letters);
        letters.forEach((letter, tone) => {
            vowelClass[letter.charCodeAt(0)] = tone + 1;
            vowelClass[letter.toUpperCase().charCodeAt(0)] = tone + 1;
        });
        toned += letters.slice(1).join('');
    }

    // Group Vietnamese vowel sequences by the vowel that takes the tone.
    // In open oa/oe/uy, use tòa, hòe and thủy. With a coda, use toàn and huỳnh.
    const open = new Map();
    const closed = new Map();
    function addNuclei(map, index, list) {
        for (const nucleus of list.split(' ')) map.set(nucleus, index);
    }
    addNuclei(open, 0, 'ai ao au ay âu ây eo êu ia iu oa oe oi ôi ơi ua ui ưa ưi ưu uy');
    addNuclei(open, 1, 'iêu oai oao oay oeo uây uê uôi uơ uya uyu ươi ươu yêu');
    addNuclei(closed, 1, 'iê oa oă oe uâ uê uô uơ uy ươ yê');
    addNuclei(closed, 2, 'uyê');
    for (const vowel of vowels) {
        open.set(vowel, 0);
        closed.set(vowel, 0);
    }

    const letters = vowels + toned;
    const tokenChar = '[\\p{L}\\p{M}\\p{N}]';
    const codaPattern = 'ch|ng|nh|[cmnpt]';
    const codaLetter = new Uint8Array(128);
    for (const letter of 'cmnptCMNPT') codaLetter[letter.charCodeAt(0)] = 1;
    const syllablePattern = `(?<!${tokenChar})(ngh|ng|nh|ch|gh|kh|ph|th|tr|[bcdđghklmnpqrstvx])?([${letters}]{2,4})(${codaPattern})?(?!${tokenChar})`;
    const syllable = new RegExp(syllablePattern, 'giu');
    const syllableAt = new RegExp(syllablePattern, 'iyu');
    const onsetLetter = /[bcdđghklmnpqrstvx]/i;
    const checkedCoda = /^(?:ch|[cpt])$/i;
    const q = 'q'.charCodeAt(0), g = 'g'.charCodeAt(0), n = 'n'.charCodeAt(0);

    function toneVariants(nuclei) {
        const variants = [new Map(), new Map(), new Map()];
        for (const [nucleus, standard] of nuclei) {
            for (const [index, glide] of ['', 'u', 'i'].entries()) {
                const run = glide + nucleus;
                const target = standard + glide.length;
                for (let source = 0; source < run.length; source++) {
                    if (source === target) continue;
                    for (let tone = 1; tone < tones.length; tone++) {
                        const place = at => run.slice(0, at) + forms.get(run[at])[tone] + run.slice(at + 1);
                        variants[index].set(place(source), place(target));
                    }
                }
            }
        }
        return variants;
    }
    const openVariants = toneVariants(open);
    const closedVariants = toneVariants(closed);

    function glideIndex(onset) {
        if (onset === 'q') return 1;
        if (onset === 'g') return 2;
        return 0;
    }

    function withCase(replacement, original, lower) {
        if (original === lower) return replacement;
        return [...replacement].map((letter, index) => original[index] === lower[index] ? letter : letter.toUpperCase()).join('');
    }

    function canonicalizeNfc(text) {
        let result = '', cursor = 0;
        for (let i = 0; i < text.length; i++) {
            const kind = vowelClass[text.charCodeAt(i)];
            if (!(kind > 1)) continue;
            if (!(vowelClass[text.charCodeAt(i - 1)] || vowelClass[text.charCodeAt(i + 1)])) continue;
            let start = i, end = i + 1;
            while (start > 0 && vowelClass[text.charCodeAt(start - 1)]) start--;
            while (end < text.length && vowelClass[text.charCodeAt(end)]) end++;
            i = end - 1;
            const length = end - start;
            if (length < 2 || length > 4) continue;

            // Only a small fraction of vowel runs need relocation. Validate
            // the whole token's onset, coda and boundaries for those runs.
            const run = text.slice(start, end);
            const lower = run.toLowerCase();
            const initial = text.charCodeAt(start - 1) | 32;
            const glide = initial === q ? 1 : initial === g && (text.charCodeAt(start - 2) | 32) !== n ? 2 : 0;
            const variants = codaLetter[text.charCodeAt(end)] ? closedVariants : openVariants;
            const replacement = variants[glide].get(lower);
            if (!replacement) continue;
            let wordStart = start;
            while (wordStart > 0 && start - wordStart < 3 && onsetLetter.test(text[wordStart - 1])) wordStart--;
            syllableAt.lastIndex = wordStart;
            const match = syllableAt.exec(text);
            if (!match || wordStart + (match[1]?.length || 0) !== start || match[2].length !== length) continue;
            // Syllables ending in a stop consonant take only acute or dot below.
            if (match[3] && checkedCoda.test(match[3]) && kind !== 3 && kind !== 6) continue;
            result += text.slice(cursor, start) + withCase(replacement, run, lower);
            cursor = end;
        }
        return cursor ? result + text.slice(cursor) : text;
    }

    function canonicalize(text) {
        return canonicalizeNfc(text.normalize('NFC'));
    }

    function searchMatcher(query) {
        const raw = String(query || '').toLowerCase();
        if (!raw) return null;
        const key = canonicalize(raw);
        // The final word may still be growing: tòa and toà should both find toàn.
        const unfinished = key.replace(syllable, (word, onset, run, coda, at) => {
            if (coda || at + word.length !== key.length) return word;
            const replacement = closedVariants[glideIndex(onset)].get(run);
            return replacement ? (onset || '') + replacement : word;
        });
        return value => {
            const text = String(value || '').toLowerCase();
            if (text.includes(raw)) return true;
            const normalized = canonicalize(text);
            return normalized.includes(key) || (unfinished !== key && normalized.includes(unfinished));
        };
    }

    function boardKeyword(value) {
        return String(value || '').normalize('NFKC').toLowerCase().trim();
    }

    return { version: 1, canonicalize, canonicalizeNfc, searchMatcher, boardKeyword };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = ReaderVietnameseText;
