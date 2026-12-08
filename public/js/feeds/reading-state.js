// Owns feeds / reading-state on the shared Alpine component.
// Methods retain their original bodies and receive the Alpine proxy as this.
const ReaderFeedsReadingState = {
    create() {
        let mutationFlush, mutationEpoch = 0;
        const readWrites = new Map();
        const recentWrites = new Map();
        return {
                readStates: new Set(),
                recentReadAt: {},
                pendingReadLinks: new Set(),
                pendingUnreadLinks: new Set(),
                pendingRecentReadLinks: new Set(),
                pendingStateMutations: {},
                userStatesSyncPromise: null,
                stateSaveError: '',
                savedStates: [],
                boardStates: [],

                hiddenStates: [],
                hiddenStateAliases: {},
                markAllUndo: null,
                markAllUndoTimer: null,

                normalizeStateLink(link) {
                    let value = String(link || '').trim().replace(/#.*$/, '');
                    if (value.includes('voz.vn/t/')) {
                        value = value
                            .replace(/[?#].*$/, '')
                            .replace(/\/(?:unread|latest|page-\d+|post-\d+)\/?$/i, '')
                            .replace(/\/+$/, '');
                    }
                    return value.replace(/\/+$/, '');
                },

                hasArticleState(list, article) {
                    const state = this[list];
                    const has = link => typeof state.has === 'function' ? state.has(link) : state.includes(link);
                    const matches = link => link && (has(link) || has(this.normalizeStateLink(link)));
                    return Boolean(matches(article?.link) || matches(article?.originalLink));
                },

                dedupeStateLinks(links) {
                    const unique = new Map();
                    for (const link of Array.isArray(links) ? links : []) {
                        const normalized = this.normalizeStateLink(link);
                        if (normalized) unique.set(normalized, normalized);
                    }
                    return [...unique.values()];
                },

                hiddenArticleCount() {
                    const aliases = this.hiddenStateAliases;
                    const identities = new Set();
                    for (const value of this.hiddenStates) {
                        const link = this.normalizeStateLink(value);
                        if (link) identities.add(Object.hasOwn(aliases, link) ? aliases[link] : link);
                    }
                    return identities.size;
                },

                mergeHiddenStateAliases(aliases) {
                    const hidden = new Set(this.hiddenStates.map(link => this.normalizeStateLink(link)));
                    this.hiddenStateAliases = Object.fromEntries(
                        Object.entries({ ...this.hiddenStateAliases, ...aliases })
                            .filter(([wrapper, destination]) => hidden.has(wrapper) || hidden.has(destination))
                    );
                },

                adjustArticleUnreadCounts(article, delta) {
                    const { feedUrl, feedCategory = 'Others' } = article;
                    const counts = this.unreadCounts;
                    const category = feedCategory || 'Others';
                    counts.total = Math.max(0, counts.total + delta);
                    if (delta > 0 || counts.feeds[feedUrl] > 0) {
                        counts.feeds[feedUrl] = (counts.feeds[feedUrl] || 0) + delta;
                    }
                    if (delta > 0 || counts.categories[category] > 0) {
                        counts.categories[category] = (counts.categories[category] || 0) + delta;
                    }
                },

                stateMutationKey(list, link) {
                    return `${list}:${this.normalizeStateLink(link)}`;
                },

                queueStateMutation(list, link, present) {
                    mutationEpoch++;
                    if (!['savedStates', 'boardStates', 'hiddenStates'].includes(list)) return;
                    const normalized = this.normalizeStateLink(link);
                    if (!normalized) return;
                    const key = this.stateMutationKey(list, normalized);
                    this.pendingStateMutations = {
                        ...this.pendingStateMutations,
                        [key]: { list, link: normalized, present: Boolean(present) }
                    };
                    if (typeof this.saveState === 'function') this.saveState();
                },

                applyPendingStateMutations(list, values) {
                    let next = this.dedupeStateLinks(values || []);
                    for (const mutation of Object.values(this.pendingStateMutations || {})) {
                        if (!mutation || mutation.list !== list || !mutation.link) continue;
                        const target = this.normalizeStateLink(mutation.link);
                        next = next.filter(link => this.normalizeStateLink(link) !== target);
                        if (mutation.present) next.push(mutation.link);
                    }
                    return this.dedupeStateLinks(next);
                },

                async flushPendingStateMutations() {
                    if (mutationFlush) return mutationFlush;
                    mutationFlush = (async () => {
                        let attemptedEpoch;
                        do {
                            attemptedEpoch = mutationEpoch;
                            for (const [key, mutation] of Object.entries(this.pendingStateMutations || {})) {
                                if (!mutation?.link || !mutation?.list || this.pendingStateMutations[key] !== mutation) continue;
                                const saved = await this.persistStateAction('/api/toggle', {
                                    link: mutation.link, list: mutation.list,
                                    forceAdd: mutation.present === true, forceRemove: mutation.present !== true
                                });
                                if (saved && this.pendingStateMutations[key] === mutation) {
                                    const next = { ...this.pendingStateMutations };
                                    delete next[key];
                                    this.pendingStateMutations = next;
                                }
                            }
                        } while (attemptedEpoch !== mutationEpoch);
                        this.saveState?.();
                    })().finally(() => { mutationFlush = null; });
                    return mutationFlush;
                },

                async persistStateAction(endpoint, body) {
                    try {
                        const json = JSON.stringify(body);
                        const response = await fetch(endpoint, {
                            method: 'POST', keepalive: json.length < 15 * 1024,
                            headers: { 'Content-Type': 'application/json' }, body: json
                        });
                        if (!response.ok) throw Error('Save failed');
                        return response;
                    } catch {
                        this.stateSaveError = 'Some article changes are waiting to sync.';
                        return null;
                    }
                },

                persistReadIntent(links, present, single = false) {
                    const pending = present ? this.pendingReadLinks : this.pendingUnreadLinks;
                    const keys = new Map(links.map(link => [this.normalizeStateLink(link), link]));
                    const save = async () => {
                        const current = [...keys].filter(([normalized]) => pending.has(normalized));
                        const payload = current.map(([, link]) => link);
                        if (!current.length) return;
                        const response = await this.persistStateAction(single ? '/api/toggle' : '/api/toggle-batch', {
                            ...(single ? { link: payload[0] } : { links: payload }), list: 'readStates',
                            ...(present ? { forceAdd: true } : { forceRemove: true })
                        });
                        if (response) current.forEach(([normalized]) => pending.delete(normalized));
                    };
                    const conflicts = new Set();
                    for (const link of keys.keys()) {
                        const previous = readWrites.get(link);
                        if (previous && previous.present !== present) conflicts.add(previous.promise);
                    }
                    const promise = conflicts.size ? Promise.all(conflicts).then(save) : save();
                    const write = { present, promise };
                    for (const link of keys.keys()) readWrites.set(link, write);
                    return promise.finally(() => {
                        for (const link of keys.keys()) if (readWrites.get(link) === write) readWrites.delete(link);
                    });
                },

                async toggleState(list, value) {
                    const link = typeof value === 'string' ? value : value?.link;
                    if (!link) return;
                    const listedArticle = this.articles.find(item => item.link === link);
                    const article = typeof value === 'string' ? listedArticle || { link } : value;
                    const removalLinks = this.dedupeStateLinks([article.originalLink, link]);
                    if (list === 'readStates') {
                        if (!this.hasArticleState(list, article)) return this.markAsReadExplicit(article);
                        const removed = new Set(removalLinks);
                        for (const alias of removed) {
                            this.pendingReadLinks.delete(alias);
                            this.pendingUnreadLinks.add(alias);
                        }
                        this.readStates = new Set([...this.readStates].filter(url => !removed.has(this.normalizeStateLink(url))));
                        if (listedArticle && !this.hasArticleState('hiddenStates', listedArticle)) {
                            this.adjustArticleUnreadCounts(listedArticle, 1);
                        }
                        this.saveState?.();
                        await this.persistReadIntent(removalLinks, false);
                        return;
                    }
                    if (list === 'boardStates' && this.isOnBoard(article)) {
                        return this.assignBoardFolder(null, article);
                    }
                    const array = this[list];
                    const isAdding = !this.hasArticleState(list, article);
                    if (isAdding) {
                        array.push(link);
                        if (list === 'hiddenStates' && removalLinks.length === 2) {
                            const [wrapper, destination] = removalLinks;
                            this.hiddenStateAliases = { ...this.hiddenStateAliases, [wrapper]: destination };
                        }
                        this.queueStateMutation(list, link, true);
                        void this.flushPendingStateMutations();
                    } else {
                        this[list] = array.filter(url => !removalLinks.includes(this.normalizeStateLink(url)));
                        if (list === 'hiddenStates') this.mergeHiddenStateAliases();
                        for (const alias of removalLinks) this.queueStateMutation(list, alias, false);
                        void this.flushPendingStateMutations();
                        

                    }
                    
                    if (list === 'hiddenStates' && listedArticle && !this.hasArticleState('readStates', listedArticle)) {
                        this.adjustArticleUnreadCounts(listedArticle, isAdding ? -1 : 1);
                    }
                    
                    if (typeof this.saveState === 'function') this.saveState();
                },

                async markAsReadExplicit(value) {
                    const link = typeof value === 'string' ? value : value.link;
                    const listedArticle = this.articles.find(a => a.link === link);
                    const article = typeof value === 'string' ? listedArticle : value;
                    this.prefetchNextAfter(link);
                    const normalized = this.normalizeStateLink(link);
                    if (this.markAllUndo) {
                        this.markAllUndo.links = this.markAllUndo.links.filter(item => this.normalizeStateLink(item) !== normalized);
                    }
                    if (normalized && !this.readStates.has(link) && !this.readStates.has(normalized)) {
                        const wasRead = this.hasArticleState('readStates', listedArticle || article);
                        this.pendingUnreadLinks.delete(normalized);
                        this.pendingReadLinks.add(normalized);
                        this.readStates = new Set([...this.readStates, link]);
                        
                        if (listedArticle && !wasRead && !this.hasArticleState('hiddenStates', listedArticle)) {
                            this.adjustArticleUnreadCounts(listedArticle, -1);
                        }

                        if (typeof ReaderPaintPersistence === 'undefined') this.saveState?.();
                        else ReaderPaintPersistence.save(this);

                        await this.persistReadIntent([link], true, true);
                    }
                },

                async markAllAsRead() {
                    const unreadInView = (this.displayedArticles || this.articles).filter(a => !this.hasArticleState('readStates', a) && !this.hasArticleState('hiddenStates', a));
                    let linksToMark = unreadInView.map(a => a.link);
                    
                    // Also mark all related articles as read
                    unreadInView.forEach(a => {
                        if (a.relatedArticles && Array.isArray(a.relatedArticles)) {
                            a.relatedArticles.forEach(r => {
                                if (!this.hasArticleState('readStates', r)) {
                                    linksToMark.push(r.link);
                                }
                            });
                        }
                    });
                    
                    linksToMark = [...new Set(linksToMark)]; // deduplicate
                    if (linksToMark.length === 0) return;

                    if (this.markAllUndoTimer) clearTimeout(this.markAllUndoTimer);
                    this.markAllUndo = { links: [...linksToMark], articles: unreadInView };
                    this.markAllUndoTimer = setTimeout(() => {
                        this.markAllUndo = null;
                        this.markAllUndoTimer = null;
                    }, 15000);

                    for (const link of this.dedupeStateLinks(linksToMark)) {
                        this.pendingUnreadLinks.delete(link);
                        this.pendingReadLinks.add(link);
                    }
                    this.readStates = new Set([...this.readStates, ...linksToMark]);
                    
                    unreadInView.forEach(article => {
                        if (this.unreadCounts.total > 0) this.unreadCounts.total--;
                        if (this.unreadCounts.feeds[article.feedUrl] > 0) this.unreadCounts.feeds[article.feedUrl]--;
                        let cat = article.feedCategory || 'Others';
                        if (this.unreadCounts.categories[cat] > 0) this.unreadCounts.categories[cat]--;
                    });

                    if (typeof this.saveState === 'function') this.saveState();

                    await this.persistReadIntent(linksToMark, true);
                    if (typeof this.saveState === 'function') this.saveState();
                },

                async undoMarkAllRead() {
                    if (!this.markAllUndo) return;
                    const undo = this.markAllUndo;
                    if (this.markAllUndoTimer) clearTimeout(this.markAllUndoTimer);
                    this.markAllUndo = null;
                    this.markAllUndoTimer = null;
                    const links = new Set(this.dedupeStateLinks(undo.links));
                    const changed = undo.articles.filter(article =>
                        links.has(this.normalizeStateLink(article.link)) && this.hasArticleState('readStates', article));
                    for (const link of links) {
                        this.pendingReadLinks.delete(link);
                        this.pendingUnreadLinks.add(link);
                    }
                    this.readStates = new Set([...this.readStates].filter(link => !links.has(this.normalizeStateLink(link))));
                    for (const article of changed) {
                        if (!this.hasArticleState('readStates', article) && !this.hasArticleState('hiddenStates', article)) {
                            this.adjustArticleUnreadCounts(article, 1);
                        }
                    }
                    if (typeof this.saveState === 'function') this.saveState();
                    await this.persistReadIntent(undo.links, false);
                    if (typeof this.saveState === 'function') this.saveState();
                },

                async fetchUniversalUserStateSnapshot() {
                    if (!this.isLoggedIn) return null;
                    try {
                        const res = await fetch('/api/user-states', { cache: 'no-store' });
                        if (!res.ok) return null;
                        return await res.json();
                    } catch {
                        return null;
                    }
                },

                async recordRecentlyRead(link) {
                    const normalized = this.normalizeStateLink(link);
                    if (!normalized) return;
                    this.recentReadAt = { ...this.recentReadAt, [normalized]: Date.now() };
                    this.pendingRecentReadLinks.add(normalized);
                    if (typeof ReaderPaintPersistence === 'undefined') this.saveState?.();
                    else ReaderPaintPersistence.save(this);
                    await this.persistRecentlyRead(normalized);
                },

                async persistRecentlyRead(link) {
                    const token = Symbol();
                    recentWrites.set(link, token);
                    const response = await this.persistStateAction('/api/recently-read', { link });
                    if (recentWrites.get(link) !== token) return;
                    recentWrites.delete(link);
                    if (!response) return;
                    const data = await response.json().catch(() => null);
                    if (!data?.link || !data.at || recentWrites.has(link)) return;
                    this.recentReadAt = { ...this.recentReadAt, [link]: Math.max(Number(data.at), this.recentReadAt[link] || 0) };
                    this.pendingRecentReadLinks.delete(link);
                },

                async syncUserStatesInBackground() {
                    if (!this.isLoggedIn) return;
                    if (!this.userStatesSyncPromise) {
                        this.userStatesSyncPromise = this.refreshUserStates().finally(() => {
                            this.userStatesSyncPromise = null;
                        });
                    }
                    return this.userStatesSyncPromise;
                },

                async refreshUserStates() {
                    try {
                        await this.flushUserPreferences();
                        await this.flushPendingStateMutations();
                        for (const link of [...this.pendingRecentReadLinks]) {
                            if (!recentWrites.has(link)) await this.persistRecentlyRead(link);
                        }
                        await this.persistReadIntent([...this.pendingReadLinks], true);
                        await this.persistReadIntent([...this.pendingUnreadLinks], false);
                        if (!this.pendingReadLinks.size && !this.pendingUnreadLinks.size && !this.pendingRecentReadLinks.size
                            && !Object.keys(this.pendingStateMutations).length) this.stateSaveError = '';
                        const res = await fetch('/api/user-states', { cache: 'no-store' });
                        if (res.ok) {
                            const data = await res.json();
                            if (data.readStates) this.readStates = new Set([...data.readStates, ...this.pendingReadLinks].filter(link => !this.pendingUnreadLinks.has(this.normalizeStateLink(link))));
                            if (data.recentReadAt) {
                                const localPending = Object.fromEntries([...this.pendingRecentReadLinks].map(link => [link, this.recentReadAt[link] || Date.now()]));
                                this.recentReadAt = { ...data.recentReadAt, ...localPending };
                            }
                            if (data.savedStates) this.savedStates = this.applyPendingStateMutations('savedStates', data.savedStates);
                            if (data.boardStates) this.boardStates = this.applyPendingStateMutations('boardStates', data.boardStates);
                            if (data.hiddenStates) this.hiddenStates = this.applyPendingStateMutations('hiddenStates', data.hiddenStates);
                            if (data.hiddenStates || data.hiddenStateAliases) this.mergeHiddenStateAliases(data.hiddenStateAliases);
                            if (data.userPreferences) {
                                const preferences = { ...data.userPreferences, ...this.pendingPreferences };
                                // VOZ resume compares the server cursor with
                                // local storage and pending writes separately.
                                for (const key of Object.keys(this.pendingPreferences || {})) {
                                    if (key.startsWith('voz_last_read_post_') && Object.hasOwn(data.userPreferences, key)) {
                                        preferences[key] = data.userPreferences[key];
                                    }
                                }
                                this.userPreferences = preferences;
                            }
                            
                        }
                    } catch (e) {
                        console.error('Failed to background sync user states:', e);
                    }
                },
        };
    }
};
