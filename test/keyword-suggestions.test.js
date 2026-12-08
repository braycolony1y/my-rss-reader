import test from 'node:test';
import assert from 'node:assert/strict';
import { buildIdfIndex, suggestKeywords, suggestionInputFor, createIdfProvider, documentFrequency } from '../src/filters/keyword-suggestions.js';
import { articleContentFilterMatches, normalizeBlockedKeywordEntries } from '../src/filters/content-filter.js';

const now = Date.parse('2026-11-20T00:00:00Z');
const day = 86400000;
const doc = (title, snippet = '', ageDays = 1) => ({ link: 'https://example.test/' + Math.random(), title, description: snippet, pubDate: new Date(now - ageDays * day).toISOString() });

// A fixed recent corpus: generic news vocabulary is everywhere, the specific names are rare.
function corpus() {
    const rows = [];
    for (let i = 0; i < 120; i++) {
        rows.push(doc(`Chính phủ cho biết năm nay kinh tế tăng trưởng ${i}`, 'Theo báo cáo, thủ tướng cho biết các bộ ngành sẽ họp vào tuần sau.'));
        rows.push(doc(`The government says report shows growth ${i}`, 'The report says the economy will grow next year, officials said.'));
    }
    rows.push(doc('Giá vàng hôm nay tăng mạnh', 'Giá vàng miếng SJC tăng.'));
    rows.push(doc('Manchester United thắng Chelsea 2-1', 'Trận đấu tại Old Trafford.'));
    rows.push(doc('Old article about Tesla Cybertruck', 'Tesla deliveries.', 40)); // outside the 14 day window
    return rows;
}
const index = buildIdfIndex(corpus(), { now });

const keywordsOf = result => result.map(item => item.keyword);

test('IDF index only counts the last 14 days and uses substring document frequency', () => {
    assert.equal(index.size, 242);
    assert.equal(documentFrequency(index, 'tesla'), 0);
    assert.equal(documentFrequency(index, 'cho biết'), 120);
    assert.equal(documentFrequency(index, 'giá vàng'), 1);
});

test('Vietnamese article: names and multi-syllable phrases, no stopwords or generic news words', () => {
    const result = suggestKeywords({
        title: 'Thủ tướng Phạm Minh Chính cho biết VinFast sẽ mở nhà máy xe điện tại Hà Tĩnh năm nay',
        snippet: 'Theo báo cáo, nhà máy xe điện VinFast tại Hà Tĩnh có công suất lớn. Ông Phạm Minh Chính cho biết dự án sẽ khởi công.',
        memberTitles: ['VinFast xây nhà máy xe điện ở Hà Tĩnh'],
        index,
    });
    const keywords = keywordsOf(result);
    assert.ok(result.length >= 4 && result.length <= 8, keywords.join('|'));
    assert.ok(keywords.includes('phạm minh chính'), keywords.join('|'));
    assert.ok(keywords.includes('vinfast'), keywords.join('|'));
    assert.ok(keywords.some(k => k.includes('hà tĩnh')), keywords.join('|'));
    assert.ok(keywords.some(k => k.includes('xe điện') || k.includes('nhà máy')), keywords.join('|'));
    for (const banned of ['cho biết', 'năm nay', 'của', 'và', 'theo báo cáo', 'báo cáo']) assert.ok(!keywords.includes(banned), banned);
    assert.ok(keywords.every(k => !/^(của|và|cho|là|có|sẽ|tại)\s/.test(k) && !/\s(của|và|cho|là|có|sẽ|tại)$/.test(k)), keywords.join('|'));
    // Overlapping n-grams are collapsed: no suggestion contains or is contained in another.
    for (const a of keywords) for (const b of keywords) if (a !== b) assert.ok(!(` ${a} `).includes(` ${b} `), `${b} inside ${a}`);
});

test('English article: words, bigrams and names; stopwords and report verbs removed', () => {
    const result = suggestKeywords({
        title: 'OpenAI says new GPT model beats Google Gemini in coding benchmark, report',
        snippet: 'OpenAI released the model on Tuesday. Sam Altman said the model beats Google Gemini on the coding benchmark.',
        index,
    });
    const keywords = keywordsOf(result);
    assert.ok(keywords.includes('openai'), keywords.join('|'));
    assert.ok(keywords.includes('sam altman'), keywords.join('|'));
    assert.ok(keywords.includes('google gemini') || keywords.includes('gemini'), keywords.join('|'));
    assert.ok(keywords.includes('coding benchmark') || keywords.includes('benchmark'), keywords.join('|'));
    for (const banned of ['says', 'report', 'the', 'new', 'said', 'on tuesday']) assert.ok(!keywords.includes(banned), banned);
    assert.ok(result.length <= 8);
});

const vietnameseStories = [
    {
        article: {
            title: 'Bộ Chính trị đồng ý chủ trương thành lập Khu kinh tế đặc biệt Long Thành, Đồng Nai',
            description: 'Bộ Chính trị đồng ý chủ trương thành lập Khu kinh tế đặc biệt Long Thành, thành phố Đồng Nai gắn với Cảng hàng không quốc tế Long Thành.',
            relatedArticles: [
                { title: 'Bộ Chính trị đồng ý chủ trương thành lập Khu kinh tế đặc biệt Long Thành, TP Đồng Nai' },
                { title: 'Đồng Nai muốn thành lập Khu kinh tế đặc biệt Long Thành - Tin nhanh chứng khoán' },
                { title: 'Bộ Chính trị đồng ý lập Khu kinh tế đặc biệt Long Thành, được áp dụng cơ chế, chính sách đặc thù - VietnamBiz' },
            ],
        },
        expected: ['bộ chính trị', 'khu kinh tế đặc biệt', 'long thành', 'đồng nai'],
        rejected: ['bộ chính', 'khu kinh', 'đặc biệt long', 'kinh tế đặc', 'chính trị đồng', 'đồng ý', 'chủ trương', 'thành lập', 'vietnambiz'],
    },
    {
        article: {
            title: 'Công an thành phố Hà Nội điều tra nguồn cung cấp khí gas trong vụ nổ trên phố Nguyễn Văn Tuyết',
            relatedArticles: [
                { title: 'Công an Hà Nội công bố nguyên nhân vụ nổ ở phố Nguyễn Văn Tuyết' },
                { title: 'Vụ nổ khí gas tại phố Nguyễn Văn Tuyết: Tiếp tục điều tra nguồn cung cấp gas' },
                { title: 'Khởi tố 359 bị can trong các vụ lừa đảo kỳ nghỉ dưỡng' },
                { title: 'Tìm hiểu vụ nổ ở phố Nguyễn Văn, Hà Nội' },
            ],
        },
        expected: ['hà nội', 'khí gas', 'vụ nổ', 'nguyễn văn tuyết'],
        rejected: ['nguyễn văn', 'văn tuyết', 'phố nguyễn', 'nguồn cung', 'công an', 'thành phố', 'điều tra', 'công bố', 'khởi tố', 'kỳ nghỉ'],
    },
    {
        article: { title: 'Robot hình người của tỷ phú Phạm Nhật Vượng xuất xưởng chỉ sau 6 tháng ra mắt thế giới, chuẩn bị sản xuất hàng loạt' },
        expected: ['robot hình người', 'phạm nhật vượng'],
        rejected: ['phạm nhật', 'tỷ phú phạm', 'vượng xuất', 'sản xuất hàng', 'hàng loạt'],
    },
    {
        article: { title: 'Vệ tinh phát hiện một phần Vạn Lý Trường Thành sụt lún, lý do không ai ngờ' },
        expected: ['vạn lý trường thành', 'vệ tinh', 'sụt lún'],
        rejected: ['vạn lý', 'trường thành', 'thành sụt', 'hiện vạn'],
    },
    {
        article: { title: 'OpenAI và Anthropic phát hiện lỗ hổng mã hóa internet khi thử nghiệm AI' },
        expected: ['openai', 'anthropic', 'lỗ hổng', 'mã hóa internet'],
        rejected: ['hổng mã', 'hiện lỗ hổng', 'thử nghiệm', 'ai'],
    },
    {
        article: { title: 'Xiaomi Watch 6 chốt lịch ra mắt 10/12: vỏ titan 46mm, kính sapphire và chế độ quần vợt chuyên nghiệp - VnReview' },
        expected: ['xiaomi watch 6', 'kính sapphire', 'quần vợt'],
        rejected: ['chốt lịch', 'vợt chuyên', 'chế độ quần', 'vnreview'],
    },
    {
        article: { title: 'Tổng Bí thư, Chủ tịch nước Tô Lâm: Việt Nam-Séc cần tạo chuyển biến mạnh mẽ về hợp tác kinh tế' },
        expected: ['tô lâm', 'việt nam-séc'],
        rejected: ['tổng bí', 'bí thư', 'tịch nước', 'chuyển biến', 'tác kinh tế'],
    },
    {
        article: { title: 'Nếu TP.HCM miễn phí xe buýt đến cuối 2027, người dân đi xe nhớ những “thủ tục” gì?' },
        expected: ['tp.hcm', 'xe buýt'],
        rejected: ['hcm', 'tp', 'tục miễn', 'đi xe'],
    },
    {
        article: { title: 'Tổng Bí thư, Chủ tịch nước Tô Lâm hội đàm với Tổng thống Belarus Aleksandr Lukashenko' },
        expected: ['tô lâm', 'aleksandr lukashenko'],
        rejected: ['belarus aleksandr lukashenko', 'tổng bí', 'tịch nước'],
    },
];

for (const { article, expected, rejected } of vietnameseStories) {
    test(`Vietnamese boundaries with and without the index — ${article.title}`, () => {
        for (const storyIndex of [null, index]) {
            const keywords = keywordsOf(suggestKeywords({ ...suggestionInputFor(article), index: storyIndex }));
            for (const term of expected) assert.ok(keywords.includes(term), `Missing ${term} in ${keywords.join('|')}`);
            for (const term of rejected) assert.ok(!keywords.includes(term), `Unexpected ${term}`);
            for (const term of keywords) {
                const entry = normalizeBlockedKeywordEntries([term]);
                assert.ok([article, ...(article.relatedArticles || [])].some(row => articleContentFilterMatches(row, entry)), term);
            }
        }
    });
}

test('a lowercase compound needs bidirectional corpus support and varying surrounding words', () => {
    const input = { title: 'Phát hiện kỳ giông trong hang' };
    const examples = [
        'Một con kỳ giông nhỏ', 'Môi trường sống của kỳ giông ở suối',
        'Cá thể kỳ giông ngủ trong hang', 'Trông thấy kỳ giông bơi dưới nước',
        'Tìm được kỳ giông gần thác', 'Bảo tồn kỳ giông hoang dã',
    ];
    const supported = buildIdfIndex(examples.map(title => doc(title)), { now });
    const fixedContext = buildIdfIndex(examples.map((_, i) => doc(`Loài kỳ giông số ${i}`)), { now });
    assert.deepEqual(keywordsOf(suggestKeywords({ ...input, index: supported })), ['kỳ giông']);
    assert.deepEqual(suggestKeywords({ ...input, index: fixedContext }), []);
    assert.deepEqual(suggestKeywords(input), []);
});

test('keeps mixed-language brands and model variants whole', () => {
    const input = { title: 'VinFast giới thiệu Galaxy S25 và iPhone 18 Pro, người dùng đặt iPad mini 8' };
    for (const storyIndex of [null, index]) {
        const keywords = keywordsOf(suggestKeywords({ ...input, index: storyIndex }));
        assert.deepEqual(new Set(keywords), new Set(['vinfast', 'galaxy s25', 'iphone 18 pro', 'ipad mini 8']));
    }
});

test('suggestions keep the content filter’s punctuation and entity normalization', () => {
    const article = {
        title: "Elon Musk’s SpaceX/Tesla agreement &amp; company plans",
        description: 'Cloud/desktop releases from &#38;#65;cme',
    };
    for (const storyIndex of [null, index]) {
        const keywords = keywordsOf(suggestKeywords({ ...suggestionInputFor(article), index: storyIndex }));
        assert.ok(keywords.includes('spacex'));
        assert.ok(keywords.every(term => articleContentFilterMatches(article, normalizeBlockedKeywordEntries([term]))), keywords.join('|'));
    }
});

test('numbers appear only as part of a name', () => {
    const result = suggestKeywords({ title: 'Samsung Galaxy S25 Ultra giảm giá 5 triệu, Euro 2028 sắp bắt đầu', snippet: '2026 2027 15 20', index });
    const keywords = keywordsOf(result);
    assert.ok(keywords.some(k => /galaxy s25/.test(k)), keywords.join('|'));
    assert.ok(keywords.every(k => /\p{L}/u.test(k)), keywords.join('|'));
    assert.ok(!keywords.some(k => /^\d+$/.test(k)));
});

test('alternate spellings of an indexed Vietnamese phrase share a suggestion key', () => {
    const input = { title: 'OpenAI phát hiện lỗ hổng mã hoá internet', memberTitles: ['OpenAI phát hiện lỗ hổng mã hóa internet'], index };
    const keywords = keywordsOf(suggestKeywords(input));
    assert.ok(keywords.includes('mã hóa internet'));
    assert.ok(!keywords.includes('mã hoá internet'));
    assert.ok(!keywordsOf(suggestKeywords({ ...input, blockedKeywords: ['mã hoá'] })).some(keyword => keyword.includes('mã hóa')));
});

test('entries already in Content filters are dropped, along with phrases containing them', () => {
    const input = { title: 'VinFast mở nhà máy xe điện tại Hà Tĩnh', snippet: 'Nhà máy VinFast ở Hà Tĩnh.', index };
    const before = keywordsOf(suggestKeywords(input));
    assert.ok(before.includes('vinfast'));
    const after = keywordsOf(suggestKeywords({ ...input, blockedKeywords: ['VINFAST', 'hà tĩnh'] }));
    assert.ok(after.every(k => !k.includes('vinfast') && !k.includes('hà tĩnh')), after.join('|'));
});

test('the existing four percent cutoff drops otherwise eligible topics', () => {
    const input = { title: 'Giá vàng tăng, VinFast ra mắt xe điện' };
    const common = buildIdfIndex([...corpus(), ...Array.from({ length: 60 }, () => doc('Giá vàng tăng'))], { now });
    assert.ok(keywordsOf(suggestKeywords(input)).includes('giá vàng'));
    const keywords = keywordsOf(suggestKeywords({ ...input, index: common }));
    assert.ok(!keywords.includes('giá vàng'));
    assert.ok(keywords.includes('vinfast'));
});

test('output is deterministic, bounded and honours limit', () => {
    const input = { title: 'Alpha Beta Gamma Delta rise as Epsilon Zeta Eta Theta fall in Iota Kappa market', snippet: 'Lambda Mu Nu Xi', index };
    assert.deepEqual(suggestKeywords(input), suggestKeywords(input));
    assert.ok(suggestKeywords(input).length <= 8);
    assert.equal(suggestKeywords({ ...input, limit: 3 }).length, 3);
    assert.deepEqual(suggestKeywords({ title: '', snippet: '' }), []);
});

test('suggestionInputFor reads cluster title, snippet and member titles', () => {
    const input = suggestionInputFor({ title: '<b>Tiêu đề</b> chính', content: '<p>Nội dung</p>', relatedArticles: [{ title: 'Tiêu đề phụ' }, {}] });
    assert.deepEqual(input, { title: 'Tiêu đề chính', snippet: 'Nội dung', memberTitles: ['Tiêu đề phụ'], fieldsArePlain: true });
});

test('IDF provider builds lazily, caches in memory and refreshes at most every 30 minutes', async () => {
    let loads = 0, clock = now;
    const provider = createIdfProvider({ loadArticles: async () => { loads++; return corpus(); }, now: () => clock });
    assert.equal(loads, 0);
    const [a, b] = await Promise.all([provider(), provider()]);
    assert.equal(loads, 1);
    assert.equal(a, b);
    clock += 29 * 60000;
    assert.equal(await provider(), a);
    assert.equal(loads, 1);
    clock += 2 * 60000;
    const refreshed = await provider();
    assert.equal(loads, 2);
    assert.notEqual(refreshed, a);
});

test('the first index build gives the server a turn before finishing', async t => {
    let time = 0;
    t.mock.method(performance, 'now', () => time += 9);
    const provider = createIdfProvider({ loadArticles: async () => corpus(), now: () => now });
    let immediateRan = false;
    setImmediate(() => { immediateRan = true; });
    assert.equal((await provider()).size, 242);
    assert.ok(immediateRan);
});

test('IDF provider keeps serving the previous index if a refresh fails', async () => {
    let clock = now, fail = false;
    const provider = createIdfProvider({ loadArticles: async () => { if (fail) throw new Error('db'); return corpus(); }, now: () => clock });
    const first = await provider();
    fail = true; clock += 31 * 60000;
    assert.equal(await provider(), first);
});
