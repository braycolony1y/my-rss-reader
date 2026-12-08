import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createReaderAssetRenderer } from '../src/ui/reader-assets.js';
import VietnameseText from '../public/js/vietnamese-text.cjs';

const spellings = [
    ['toà hoà thuỷ', 'tòa hòa thủy'],
    ['cừơi cươì hào', 'cười cười hào'],
    ['qúy qúê qúôc', 'quý quế quốc'],
    ['gía gìa gỉang gì gìn', 'giá già giảng gì gìn'],
    ['tòan hùynh qủa khuỷu khủyu', 'toàn huỳnh quả khuỷu khuỷu'],
    ['HOÀ cỪƠI TÒa qÚY', 'HÒA cƯỜI TÒa qUÝ'],
    ['CÀ PHÊ. café, José và Beyoncé!', 'CÀ PHÊ. café, José và Beyoncé!'],
    ['HÒA hoa hoá hóa hoạ họa hóá', 'HÒA hoa hóa hóa họa họa hóá'],
    ['hoà2 2hoà caféhoà hoàç éhoà', 'hoà2 2hoà caféhoà hoàç éhoà'],
    ['tòa toa u ư o ô ơ ua ưa óa oá', 'tòa toa u ư o ô ơ ua ưa óa óa']
];

test('tone placement is idempotent, case-preserving, and length-preserving in NFC', () => {
    for (const [input, expected] of spellings) {
        for (const value of [input, input.normalize('NFD')]) {
            assert.equal(VietnameseText.canonicalize(value), expected, value);
            assert.equal(VietnameseText.canonicalize(value).length, value.normalize('NFC').length);
        }
        assert.equal(VietnameseText.canonicalize(expected), expected);
    }
});

test('the same implementation is in the classic Reader bundle', async () => {
    const script = await createReaderAssetRenderer().script();
    const context = vm.createContext({});
    // Bundle modules are declarations until the classic app entry point runs.
    new vm.Script(script);
    vm.runInContext(script.slice(0, script.indexOf('const ReaderComponent')), context);
    for (const [value, expected] of spellings) {
        assert.equal(vm.runInContext(`ReaderVietnameseText.canonicalize(${JSON.stringify(value)})`, context), expected);
    }
});

test('search finds tone variants, preserves live prefixes, and keeps unaccented words distinct', () => {
    for (const term of ['toà', 'tòa', 'TOÀ'.normalize('NFD')]) {
        const matches = VietnameseText.searchMatcher(term);
        for (const title of ['Tòa án', 'Toà án', 'An toàn', 'An tòan']) assert.ok(matches(title), `${term} in ${title}`);
        assert.equal(matches('toa tàu'), false);
    }
    assert.ok(VietnameseText.searchMatcher('bảo đảm tòa')('bảo đảm toàn diện'));
    assert.ok(VietnameseText.searchMatcher('ào')('Họ trào lên'), 'old mid-word matches are preserved');
    assert.ok(VietnameseText.searchMatcher('cười')('Nhìn cừơi'));
    assert.equal(VietnameseText.searchMatcher('hoa')('HÒA'), false);
});
