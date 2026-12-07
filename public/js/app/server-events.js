// Owns app / server-events on the shared Alpine component.
// Methods retain their original bodies and receive the Alpine proxy as this.
const ReaderAppServerEvents = {
    create() {
        return {

                // APP_EVENT_STREAM_CLIENT_V1
                serverEvents: null,
                serverEventsConnected: false,
                serverEventSessionTimer: null,
                serverEventsFallbackTimer: null,
                serverEventUserStateTimer: null,

                async addStateCards(filterType, links) {
                    if (!links.length || this.selectedFilterType !== filterType || (this.isMobile && this.currentPage !== 1) || this.searchQuery) return;
                    const known = new Set(this.articles.flatMap(article => this.dedupeStateLinks([article.link, article.originalLink])));
                    const requested = this.dedupeStateLinks(links).filter(link => !known.has(link)).slice(0, 25);
                    if (!requested.length) return;
                    const generation = this.articleRequestGeneration;
                    const filterValue = this.selectedFilterValue;
                    try {
                        const response = await fetch('/api/data/state-cards', {
                            method: 'POST', headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ filterType, filterValue, hideRead: this.hideRead, links: requested })
                        });
                        if (!response.ok) return;
                        const { articles } = await response.json();
                        if (!articles?.length || this.articleRequestGeneration !== generation || (this.isMobile && this.currentPage !== 1)
                            || this.selectedFilterType !== filterType || this.selectedFilterValue !== filterValue) return;
                        const current = new Set(this.articles.flatMap(article => this.dedupeStateLinks([article.link, article.originalLink])));
                        this.articles = [...articles.filter(article => !this.dedupeStateLinks([article.link, article.originalLink])
                            .some(link => current.has(link))), ...this.articles];
                    } catch {
                        // The next tab visit can still obtain the complete current page.
                    }
                },

                startServerEvents() {
                    if (
                        !this.isLoggedIn ||
                        this.serverEvents ||
                        typeof EventSource ===
                            'undefined'
                    ) {
                        return;
                    }

                    const source =
                        new EventSource(
                            '/api/events'
                        );

                    this.serverEvents =
                        source;

                    let checkingSession = false, wasConnected = false;
                    const connected =
                        () => {
                            if (this.serverEvents !== source) return;
                            clearTimeout(this.serverEventSessionTimer);
                            this.serverEventSessionTimer = null;
                            if (wasConnected && !this.serverEventsConnected) {
                                void this.syncUserStatesInBackground?.();
                                void this.fetchContentFilterSettings?.();
                                void this.loadCacheState?.();
                            }
                            wasConnected = true;
                            this.serverEventsConnected = true;
                        };

                    source.onopen =
                        connected;

                    source.addEventListener(
                        'ready',
                        connected
                    );

                    source.addEventListener(
                        'user-state-changed',
                        event => {

                            let data;

                            try {
                                data =
                                    JSON.parse(
                                        event.data ||
                                            '{}'
                                    );
                            } catch {
                                return;
                            }

                            if (
                                data.kind ===
                                    'preference' &&
                                data.key
                            ) {
                                if (
                                    !Object.prototype.hasOwnProperty.call(
                                        this.pendingPreferences,
                                        data.key
                                    )
                                ) {
                                    this.userPreferences = {
                                        ...this.userPreferences,
                                        [data.key]:
                                            data.value
                                    };

                                    if (data.key === 'theme' && ['classic', 'glass', 'glass-light'].includes(data.value)) {
                                        this.theme = data.value;
                                        localStorage.setItem('theme', data.value);
                                    }
                                    if (data.key === 'hideRead' && typeof data.value === 'boolean') {
                                        this.hideRead = data.value;
                                        if (this.selectedFilterType !== 'recent') this.fetchData(false, false, true);
                                    }
                                }

                                return;
                            }

                            if (data.kind === 'recent-read' && data.link) {
                                const at = Math.max(Number(data.at) || 0, this.recentReadAt[data.link] || 0);
                                this.recentReadAt = { ...this.recentReadAt, [data.link]: at };
                                void this.addStateCards('recent', [data.link]);
                                return;
                            }

                            if (
                                ![
                                    'toggle',
                                    'toggle-batch'
                                ].includes(
                                    data.kind
                                ) ||
                                !Array.isArray(
                                    data.changes
                                )
                            ) {
                                return;
                            }

                            const changes =
                                data.changes.filter(
                                    change =>
                                        change &&
                                        typeof change.link ===
                                            'string'
                                );

                            if (
                                !changes.length
                            ) {
                                return;
                            }

                            if (data.list === 'readStates') {
                                const previous = new Set(this.dedupeStateLinks([...this.readStates]));
                                const next = new Set(previous);
                                for (const { link, present } of changes) {
                                    const normalized = this.normalizeStateLink(link);
                                    if (present) next.add(normalized);
                                    else next.delete(normalized);
                                }
                                for (const link of this.pendingReadLinks) next.add(link);
                                for (const link of this.pendingUnreadLinks) next.delete(link);
                                this.readStates = next;
                                for (const list of ['savedStates', 'boardStates']) {
                                    const bumped = data.reordered?.[list];
                                    if (!bumped?.length) continue;
                                    const links = new Set(bumped.map(link => this.normalizeStateLink(link)));
                                    this[list] = this.applyPendingStateMutations(list, [
                                        ...this[list].filter(link => !links.has(this.normalizeStateLink(link))), ...bumped
                                    ]);
                                }
                                if (this.unreadCounts) {
                                    for (const article of this.articles || []) {
                                        const keys = [article.link, article.originalLink].map(link => this.normalizeStateLink(link)).filter(Boolean);
                                        const before = keys.some(link => previous.has(link)), after = keys.some(link => next.has(link));
                                        if (before !== after && !this.hasArticleState('hiddenStates', article)) this.adjustArticleUnreadCounts(article, after ? -1 : 1);
                                    }
                                }
                                void this.addStateCards('recent', changes.filter(change => change.present).map(change => change.link));
                                return;
                            }

                            const applyArrayDelta = current => {
                                const next = new Set(this.dedupeStateLinks(current));
                                for (const { link, present } of changes) {
                                    const normalized = this.normalizeStateLink(link);
                                    next.delete(normalized);
                                    if (present) next.add(normalized);
                                }
                                return this.applyPendingStateMutations(data.list, [...next]);
                            };

                            if (
                                data.list ===
                                    'savedStates'
                            ) {
                                this.savedStates =
                                    applyArrayDelta(
                                        this.savedStates
                                    );
                            } else if (
                                data.list ===
                                    'boardStates'
                            ) {
                                this.boardStates =
                                    applyArrayDelta(
                                        this.boardStates
                                    );
                            } else if (
                                data.list ===
                                    'hiddenStates'
                            ) {
                                const previous = new Set(this.dedupeStateLinks(this.hiddenStates));
                                this.hiddenStates = applyArrayDelta(this.hiddenStates);
                                this.mergeHiddenStateAliases?.();
                                if (this.unreadCounts) {
                                    for (const article of this.articles || []) {
                                        if (this.hasArticleState('readStates', article)) continue;
                                        const before = [article.link, article.originalLink]
                                            .some(link => previous.has(this.normalizeStateLink(link)));
                                        const after = this.hasArticleState('hiddenStates', article);
                                        if (before !== after) this.adjustArticleUnreadCounts(article, after ? -1 : 1);
                                    }
                                }
                            }
                            const type = { savedStates: 'saved', boardStates: 'board', hiddenStates: 'hidden' }[data.list];
                            if (type) void this.addStateCards(type, changes.filter(change => change.present).map(change => change.link));
                        }
                    );

                    source.addEventListener('content-filter-changed', event => {
                        try {
                            const data = JSON.parse(event.data || '{}');
                            if (Array.isArray(data.keywords)) this.applyFeedbackKeywordList(data.keywords, data.revision);
                        } catch {}
                    });

                    const boardDeltas = [];
                    let boardSnapshotRequest = 0;
                    const refreshLegacyBoardFolder = async () => {
                        const request = ++boardSnapshotRequest;
                        const version = this.boardMutationVersion;
                        const state = await this.fetchUniversalUserStateSnapshot();
                        if (!state || request !== boardSnapshotRequest || this.serverEvents !== source ||
                            this.boardSavePending || version !== this.boardMutationVersion) return;
                        if (state.boardStates) this.boardStates = this.applyPendingStateMutations('boardStates', state.boardStates);
                        for (const key of ['boardFolders', 'boardFolderMappings']) {
                            if (Object.hasOwn(state.userPreferences || {}, key)) this.userPreferences[key] = state.userPreferences[key];
                        }
                        if (!document.hidden) void this.loadCacheState();
                    };
                    source.addEventListener('board-cache-changed', event => {
                        try {
                            const { kind, folder, url, originalLink, threadId, cacheMember } = JSON.parse(event.data || '{}');
                            if (kind === 'folder' && threadId) {
                                const apply = () => {
                                    if (!url) return void refreshLegacyBoardFolder();
                                    boardSnapshotRequest++;
                                    this.applyBoardFolderResult({ thread_id: threadId, url, folder, cacheMember }, { link: url, originalLink }, folder);
                                    if (folder && (!this.selectedFilterValue || this.selectedFilterValue === folder)) void this.addStateCards('board', [url]);
                                };
                                if (!this.boardSavePending) apply();
                                else boardDeltas.push(apply);
                            } else if (!document.hidden) this.loadCacheState();
                        } catch {}
                    });
                    this.applyPendingBoardEvents = () => boardDeltas.splice(0).forEach(apply => apply());

                    source.onerror = () => {
                        if (this.serverEvents !== source) return;
                        this.serverEventsConnected = false;
                        if (checkingSession || this.serverEventSessionTimer !== null) return;
                        this.serverEventSessionTimer = setTimeout(async () => {
                            this.serverEventSessionTimer = null;
                            checkingSession = true;
                            try {
                                const response = await fetch('/api/session');
                                const session = response.ok ? await response.json() : null;
                                if (session?.authenticated === false && this.serverEvents === source && !this.serverEventsConnected) {
                                    this.showLogin();
                                }
                            } catch {
                                // Fetch and stream failures can both be transient.
                            } finally {
                                checkingSession = false;
                            }
                        }, 250);
                    };
                },

                stopServerEvents() {
                    clearTimeout(this.serverEventSessionTimer);
                    this.serverEventSessionTimer = null;
                    clearTimeout(
                        this.serverEventUserStateTimer
                    );

                    this.serverEventUserStateTimer =
                        null;

                    if (
                        this.serverEvents
                    ) {
                        this.serverEvents.close();
                    }

                    this.serverEvents =
                        null;

                    this.serverEventsConnected =
                        false;
                },
        };
    }
};
