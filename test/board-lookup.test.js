import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

test('Board indexes preserve aliases, replacement, optimistic edits and rollback without repeated URL scans', () => {
    const context = vm.createContext({window: {}, URL});
    for (const name of ['lookup','folders']) vm.runInContext(readFileSync(new URL(`../public/js/board/${name}.js`, import.meta.url),'utf8'),context);
    const app = vm.runInContext('ReaderBoardFolders.create()',context);
    app.normalizeStateLink = value => value.split('#')[0];
    app.boardStates = ['https://voz.vn/t/example.123/page-2'];
    app.userPreferences = {boardFolderMappings:{'https://voz.vn/t/example.123/page-2':'first','https://voz.vn/t/123/':'second'}};
    const original = app.boardIdentity.bind(app); let calls = 0;
    app.boardIdentity = value => {calls++; return original(value);};
    assert.equal(app.isOnBoard('https://voz.vn/t/123/unread'),true);
    assert.equal(app.boardFolderFor('https://voz.vn/t/123/'), 'first');
    calls = 0;
    for (let i=0;i<100;i++) {app.isOnBoard('https://voz.vn/t/123/');app.boardFolderFor('https://voz.vn/t/123/');}
    assert.equal(calls,200);
    const previous = app.boardStates;
    app.applyBoardFolderResult({thread_id:'id',url:'https://example.test/new'}, {link:'https://example.test/new'}, 'saved');
    assert.equal(app.isOnBoard('https://example.test/new'),true);
    assert.equal(app.boardFolderFor('https://example.test/new'),'saved');
    app.boardStates = previous;
    assert.equal(app.isOnBoard('https://example.test/new'),false);
    app.applyBoardFolderResult({thread_id:'id'}, {link:'https://voz.vn/t/123/'}, null);
    assert.equal(app.isOnBoard('https://voz.vn/t/123/'),false);
    assert.equal(app.boardFolderFor('https://voz.vn/t/123/'),null);
});

test('a failed folder move restores its membership without replacing a newly opened tab', async () => {
    const context = vm.createContext({ URL, window: {}, document: { getElementById: () => null } });
    for (const name of ['lookup', 'folders']) {
        vm.runInContext(readFileSync(new URL(`../public/js/board/${name}.js`, import.meta.url), 'utf8'), context);
    }
    const app = vm.runInContext('ReaderBoardFolders.create()', context);
    const moved = { link: 'https://example.test/moved' };
    const peer = { link: 'https://example.test/peer' };
    Object.assign(app, {
        articles: [moved], boardStates: [moved.link], normalizeStateLink: value => value ?? '',
        selectedFilterType: 'board', selectedFilterValue: 'before', articleRequestGeneration: 1,
        userPreferences: { theme: 'classic', boardFolders: ['before'], boardFolderMappings: { [moved.link]: 'before' } }
    });
    const request = Promise.withResolvers();
    app.cacheRequest = () => request.promise;
    const save = app.assignBoardFolder('after', moved);
    assert.equal(app.boardFolderFor(moved), 'after');
    assert.equal(app.articles.length, 0);
    app.selectedFilterType = 'today';
    app.articleRequestGeneration++;
    app.articles = [peer];
    app.boardStates.push(peer.link);
    app.userPreferences.theme = 'glass';
    app.userPreferences.boardFolderMappings[peer.link] = 'peer folder';
    request.reject(Error('Could not save'));
    await save;
    assert.equal(app.articles[0], peer);
    assert.equal(app.userPreferences.theme, 'glass');
    assert.equal(app.isOnBoard(peer), true);
    assert.equal(app.boardFolderFor(peer), 'peer folder');
    assert.equal(app.boardFolderFor(moved), 'before');
    assert.equal(app.boardModalOpen, true);
});
