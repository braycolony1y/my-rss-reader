// Owns board / folders on the shared Alpine component.
// Methods retain their original bodies and receive the Alpine proxy as this.
const ReaderBoardFolders = {
    create() {
        return {
                boardModalOpen: false,
                boardModalArticle: null,
                boardSavePending: false,
                boardMutationVersion: 0,
                boardSavingFolder: null,
                newBoardFolderName: '',

                boardIdentity(article) {
                    const raw = typeof article === 'string' ? article : article?.resolvedLink || article?.originalLink || article?.link;
                    if (!raw) return '';
                    try {
                        const u = new URL(raw);
                        const match = u.pathname.match(/^\/(?:t|threads)\/(?:[^/]*\.)?(\d+)(?:\/|$)/i);
                        if (match) return `${u.hostname.toLowerCase()}:thread:${match[1]}`;
                    } catch {}
                    return this.normalizeStateLink(raw);
                },
                boardArticleIdentities(article) {
                    const ids = [this.boardIdentity(article)];
                    if (/^https?:\/\/news\.google\.com\//i.test(article?.originalLink || '')) {
                        ids.push(this.boardIdentity(article.link), this.boardIdentity(article.originalLink));
                    }
                    return ids.filter(Boolean);
                },
                isOnBoard(article) {
                    const members = ReaderBoardLookup.members(this.boardStates, url => this.boardIdentity(url));
                    return this.boardArticleIdentities(article).some(id => members.has(id));
                },
                boardFolderFor(article) {
                    const folders = ReaderBoardLookup.folders(this.userPreferences.boardFolderMappings || {}, url => this.boardIdentity(url));
                    return this.boardArticleIdentities(article).map(id => folders.get(id)).find(Boolean) || null;
                },
                openBoardModal(article) {
                    if (this.boardSavePending) return;
                    this.cacheNotice = '';
                    this.boardModalArticle = article;
                    this.newBoardFolderName = '';
                    this.boardModalOpen = true;
                },

                applyBoardFolderResult(data, article, folder) {
                    const ids = new Set(this.boardArticleIdentities(article));
                    const matches = value => this.boardArticleIdentities(value).some(id => ids.has(id));
                    if (data.thread_id) {
                        if (Object.hasOwn(data, 'folder')) folder = data.folder;
                        const existing = this.boardStates.find(matches);
                        if (folder === null) this.boardStates = this.boardStates.filter(url => !matches(url));
                        else if (!existing) this.boardStates = [...this.boardStates, data.url];
                        const mappings = { ...(this.userPreferences.boardFolderMappings || {}) };
                        for (const url of Object.keys(mappings)) if (matches(url)) delete mappings[url];
                        if (folder !== null) mappings[data.url] = folder;
                        this.userPreferences.boardFolderMappings = mappings;
                        if (folder !== null) this.userPreferences.boardFolders = [...new Set([...(this.userPreferences.boardFolders || []), folder])];
                    } else {
                        this.boardStates = data.boardStates;
                        this.userPreferences = { ...this.userPreferences, ...data.userPreferences };
                    }
                    if (data.cacheMember) this.cacheMembers[data.cacheMember.thread_id] = data.cacheMember;
                    if (this.selectedFilterType === 'board' && (folder === null || (this.selectedFilterValue && this.selectedFilterValue !== folder))) {
                        const container = document.getElementById('scroll-container');
                        const scrollTop = container?.scrollTop;
                        this.articles = this.articles.filter(item => !matches(item));
                        if (container && this.$nextTick) this.$nextTick(() => { container.scrollTop = scrollTop; });
                    }
                },

                async assignBoardFolder(folderName, source = this.boardModalArticle) {
                    if (this.boardSavePending) return;
                    if (!source) {
                        this.cacheNotice = 'Choose an article before saving to Board.';
                        return;
                    }

                    const id = this.boardIdentity(source);
                    const fromGoogleNews = /^https?:\/\/news\.google\.com\//i.test(source.originalLink || '');
                    const optimisticUrl = fromGoogleNews ? source.link : source.originalLink || source.link;

                    /*
                     * Optimistic Board mutation:
                     * make Save / Remove feel instant while durable persistence
                     * completes in the background.
                     */
                    const ids = new Set(this.boardArticleIdentities(source));
                    const matches = value => this.boardArticleIdentities(value).some(id => ids.has(id));
                    const view = () => JSON.stringify([this.articleRequestGeneration, this.currentPage, this.selectedFilterType,
                        this.selectedFilterValue, this.searchQuery, this.hideRead]);
                    const leavingView = this.selectedFilterType === 'board' &&
                        (folderName === null || (this.selectedFilterValue && this.selectedFilterValue !== folderName));
                    const before = {
                        view: view(),
                        removed: leavingView ? this.articles.map((article, index) => ({ article, index }))
                            .filter(({ article }) => matches(article)) : [],
                        board: this.boardStates.slice(),
                        mappings: { ...this.userPreferences.boardFolderMappings },
                        folderExists: this.userPreferences.boardFolders?.includes(folderName)
                    };

                    this.boardSavePending = true;
                    this.boardMutationVersion++;
                    this.boardSavingFolder = folderName;
                    this.cacheNotice = '';

                    /*
                     * Apply the compact result locally before doing any network
                     * or disk work.
                     */
                    this.applyBoardFolderResult(
                        {
                            thread_id: id,
                            url: optimisticUrl,
                            folder: folderName
                        },
                        source,
                        folderName
                    );

                    /*
                     * Close immediately. The request below may take seconds,
                     * but the user no longer waits on it.
                     */
                    this.boardModalOpen = false;

                    try {
                        // Board membership needs metadata only, never rendered
                        // HTML or embedded image payloads.
                        const article = fromGoogleNews ? { originalLink: source.originalLink.slice(0, 4096) } : {};

                        for (const key of [
                            'link',
                            'resolvedLink',
                            'title',
                            'feedUrl',
                            'feedTitle',
                            'feedCategory',
                            'pubDate'
                        ]) {
                            const value =
                                key === 'link'
                                    ? optimisticUrl
                                    : source[key];

                            if (typeof value === 'string') {
                                article[key] = value.slice(
                                    0,
                                    key === 'title' ? 2000 : 4096
                                );
                            }
                        }

                        if (
                            typeof source.image === 'string' &&
                            /^https?:\/\//i.test(source.image) &&
                            source.image.length <= 4096
                        ) {
                            article.image = source.image;
                        }

                        const data = await this.cacheRequest(
                            '/api/board-cache/folder',
                            {
                                method: 'POST',
                                headers: {
                                    'Content-Type': 'application/json'
                                },
                                body: JSON.stringify({
                                    article,
                                    folder: folderName,
                                    compact: true
                                }),
                                keepalive: true
                            }
                        );

                        /*
                         * Reconcile with the authoritative server result.
                         * Usually this is now a no-op visually.
                         */
                        this.applyBoardFolderResult(
                            data,
                            source,
                            folderName
                        );

                        this.cacheNotice = '';
                    } catch (e) {
                        const board = this.boardStates.filter(url => !matches(url));
                        before.board.forEach((url, index) => {
                            if (matches(url)) board.splice(index, 0, url);
                        });
                        this.boardStates = board;
                        const mappings = { ...this.userPreferences.boardFolderMappings };
                        for (const url of Object.keys(mappings)) if (matches(url)) delete mappings[url];
                        for (const [url, folder] of Object.entries(before.mappings)) {
                            if (matches(url)) mappings[url] = folder;
                        }
                        this.userPreferences.boardFolderMappings = mappings;
                        if (before.removed.length && before.view === view()) {
                            const cards = this.articles.slice();
                            for (const { article, index } of before.removed) {
                                if (!cards.includes(article)) cards.splice(index, 0, article);
                            }
                            this.articles = cards;
                        }
                        if (folderName !== null && !before.folderExists && !Object.values(mappings).includes(folderName)) {
                            this.userPreferences.boardFolders = this.userPreferences.boardFolders.filter(folder => folder !== folderName);
                        }

                        this.cacheNotice =
                            e?.message ||
                            'Could not save Board changes';

                        /*
                         * Re-open so the failure is visible and retryable.
                         */
                        this.boardModalArticle = source;
                        this.boardModalOpen = true;
                    } finally {
                        this.boardSavePending = false;
                        this.boardSavingFolder = null;
                        this.applyPendingBoardEvents?.();
                    }
                },

                createNewBoardFolder() {
                    const name = this.newBoardFolderName.trim();
                    if (name) this.assignBoardFolder(name);
                },

                async removeArticleFromBoard() {
                    await this.assignBoardFolder(null);
                },
        };
    }
};
