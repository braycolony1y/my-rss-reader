// Owns app / bootstrap on the shared Alpine component.
// Methods retain their original bodies and receive the Alpine proxy as this.
const ReaderAppBootstrap = {
    create() {
        let authGeneration = 0;
        return {
                isLoggedIn: false,
                authLegacy: false,
                password: '',
                loginError: '',

                showLogin() {
                    authGeneration++;
                    document.cookie = 'auth=; Max-Age=0; Path=/; SameSite=Lax';
                    window.__rssInitialDataRequest = null;
                    if (this.articleOverlayOpen) this.closeArticleOverlay({ closeAll: true });
                    this.stopServerEvents();
                    this.isLoggedIn = false;
                    this.authLegacy = false;
                },

                installSessionGuard() {
                    const request = globalThis.fetch.bind(globalThis);
                    globalThis.fetch = async (input, options) => {
                        const generation = authGeneration;
                        const response = await request(input, options);
                        if (response.status !== 401 || generation !== authGeneration) return response;
                        const url = new URL(input?.url ?? input, window.location.href);
                        if (url.origin !== window.location.origin || !url.pathname.startsWith('/api/') || url.pathname === '/api/login') return response;
                        const sessionRequired = await response.clone().text().then(body => {
                            if (body.trim().toLowerCase() === 'unauthorized') return true;
                            try {
                                const error = JSON.parse(body);
                                return error?.code === 'SESSION_REQUIRED' || /^unauthorized$/i.test(error?.error);
                            } catch { return false; }
                        }).catch(() => false);
                        if (sessionRequired && generation === authGeneration) this.showLogin();
                        return response;
                    };
                    const early = window.__rssInitialDataRequest;
                    const generation = authGeneration;
                    early?.promise.then(() => {
                        if (early.sessionRequired && generation === authGeneration) this.showLogin();
                    });
                },

                async initApp() {
                    this.installSessionGuard();
                    setInterval(() => { if (document.hidden) return; this.clockNow = Date.now(); this.updateSourceTimes(); }, 30000);
                    document.addEventListener('visibilitychange', () => { this.clockNow = Date.now(); this.updateSourceTimes(); });
                    document.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') this.toggleSourceTime(event); });
                    this.$watch('isLoggedIn', () => this.loadCacheState());
                    this.$watch('overlayRequestId', requestId => ReaderPublisherVerification.requestChanged(this, requestId));
                    // While the reader is open the feed behind it is static, dimmed and
                    // mostly covered. Flag it so CSS can drop the per-frame backdrop
                    // filters and glow blurs that would otherwise be re-evaluated under
                    // the scrolling panel. The flag lands after the 300ms fade-in so the
                    // transition itself is unchanged, and clears the moment it closes.
                    let readerOpenTimer = 0;
                    this.$watch('articleOverlayOpen', open => {
                        clearTimeout(readerOpenTimer);
                        const root = document.documentElement;
                        if (!open) { root.removeAttribute('data-reader-open'); return; }
                        readerOpenTimer = setTimeout(() => {
                            if (this.articleOverlayOpen) root.setAttribute('data-reader-open', '');
                        }, 350);
                    });
                    setInterval(() => { if (!document.hidden) this.loadCacheState(); }, 60000);
                    this.installTooltipDismissListeners();
                    const generation = authGeneration;
                    const session = await fetch('/api/session').then(response => response.ok ? response.json() : null).catch(() => null);
                    if (session && !session.authenticated && generation === authGeneration) this.showLogin();
                    if (session?.authenticated && generation === authGeneration) {
                        this.authLegacy = session.legacy === true;
                        this.isLoggedIn = true;
                        this.loadCacheState();
                        this.fetchContentFilterSettings();
                        this.fetchSmartSettings();
                        this.fetchSmartSources();
                        const universalState = await this.fetchUniversalUserStateSnapshot();
                        if (universalState) {
                            this.readStates = new Set(universalState.readStates || []);
                            this.savedStates = this.dedupeStateLinks(universalState.savedStates || []);
                            this.boardStates = this.dedupeStateLinks(universalState.boardStates || []);
                            this.hiddenStates = this.dedupeStateLinks(universalState.hiddenStates || []);
                            this.mergeHiddenStateAliases?.(universalState.hiddenStateAliases);
                            this.recentReadAt = universalState.recentReadAt || {};
                            this.userPreferences = universalState.userPreferences || {};
                            this.categoryOrder = universalState.categoryOrder || [];
                            if (typeof this.userPreferences.hideRead === 'boolean') this.hideRead = this.userPreferences.hideRead;
                            if (['classic', 'glass', 'glass-light'].includes(this.userPreferences.theme)) this.theme = this.userPreferences.theme;
                        }
                        
                        // Try to restore state from sessionStorage or localStorage (handles iOS Safari & Chrome mobile tab eviction)
                        const saved = sessionStorage.getItem('rssAppState') || localStorage.getItem('rssAppState');
                        let restoredFromCache = false;
                        let cacheMatchesSmartDefault = false;
                        if (saved) {
                            try {
                                const state = JSON.parse(saved);
                                const age = Date.now() - (state.savedAt || 0);
                                if (state.articles && state.articles.length > 0) {
                                    const currentMatching = state.keywordMatchingVersion === ReaderVietnameseText.version;
                                    this.feeds = state.feeds || [];
                                    this.pendingReadLinks = new Set(this.dedupeStateLinks(state.pendingReadLinks));
                                    this.pendingUnreadLinks = new Set(this.dedupeStateLinks(state.pendingUnreadLinks));
                                    this.pendingRecentReadLinks = new Set(state.pendingRecentReadLinks || []);
                                    this.pendingStateMutations = state.pendingStateMutations && typeof state.pendingStateMutations === 'object' ? state.pendingStateMutations : {};
                                    this.pendingPreferences = state.pendingPreferences && typeof state.pendingPreferences === 'object' ? state.pendingPreferences : {};
                                    this.readStates = new Set([...(universalState?.readStates || state.readStates || []), ...this.pendingReadLinks].filter(link => !this.pendingUnreadLinks.has(this.normalizeStateLink(link))));
                                    this.recentReadAt = { ...(universalState?.recentReadAt || state.recentReadAt || {}) };
                                    for (const link of this.pendingRecentReadLinks) this.recentReadAt[link] ||= Date.now();
                                    this.savedStates = this.applyPendingStateMutations('savedStates', universalState?.savedStates || state.savedStates || []);
                                    this.boardStates = this.applyPendingStateMutations('boardStates', universalState?.boardStates || state.boardStates || []);
                                    this.hiddenStates = this.applyPendingStateMutations('hiddenStates', universalState?.hiddenStates || state.hiddenStates || []);
                                    this.mergeHiddenStateAliases?.({ ...state.hiddenStateAliases, ...universalState?.hiddenStateAliases });
                                    this.userPreferences = { ...(universalState?.userPreferences || state.userPreferences || {}), ...this.pendingPreferences };
                                    if (['classic', 'glass', 'glass-light'].includes(this.userPreferences.theme)) this.theme = this.userPreferences.theme;
                                    this.smartClusterVersion = state.smartClusterVersion || '';
                                    this.smartRegion = state.smartRegion === 'vietnam' ? 'vietnam' : 'global';
                                    this.categoryOrder = universalState?.categoryOrder || state.categoryOrder || [];
                                    if (typeof this.userPreferences.hideRead === 'boolean') this.hideRead = this.userPreferences.hideRead;
                                    this.unreadCounts = state.unreadCounts || { feeds: {}, categories: {}, total: 0 };
                                    const hashFilter = this.getFilterFromHash();
                                    if (hashFilter) {
                                        this.selectedFilterType = hashFilter.type;
                                        this.selectedFilterValue = hashFilter.value;
                        if (hashFilter.type === 'smart') this.smartRegion = String(hashFilter.value).endsWith('_vietnam') ? 'vietnam' : 'global';
                                    } else {
                                        const universalView = this.userPreferences.currentView;
                                        this.selectedFilterType = universalView?.type || state.selectedFilterType || 'smart';
                                        this.selectedFilterValue = Object.prototype.hasOwnProperty.call(universalView || {}, 'value') ? universalView.value : (state.selectedFilterValue || 'news_vietnam');
                                        window.history.replaceState(null, null, `#${this.selectedFilterType}${this.selectedFilterValue ? '/' + this.selectedFilterValue : ''}`);
                                    }
                                    this.expandedCategories = state.expandedCategories || this.categories.map(c => c.name);
                                    if (!currentMatching) {
                                        await this.fetchData();
                                    } else {
                                        this.articles = state.articles;
                                        this.articleKeywordMatchingVersion = state.keywordMatchingVersion;
                                        cacheMatchesSmartDefault = this.selectedFilterType === state.selectedFilterType && this.selectedFilterValue === state.selectedFilterValue;
                                        this.currentPage = state.currentPage || 1;
                                        ReaderFeedPageSession.restore(this, state.feedPageSession);
                                        this.hasMore = state.hasMore !== undefined ? state.hasMore : true;
                                        restoredFromCache = true;
                                        // Robust multi-stage scroll position restoration (handles lazy image loading and viewport shifts on mobile)
                                        const scrollY = cacheMatchesSmartDefault ? (state.scrollY || 0) : 0;
                                        this.lastSavedScrollY = scrollY;
                                        const restoreScroll = () => {
                                            const sc = document.getElementById('scroll-container');
                                            if (sc && scrollY > 0) sc.scrollTop = scrollY;
                                        };
                                        this.$nextTick(restoreScroll);
                                        setTimeout(restoreScroll, 50);
                                        setTimeout(restoreScroll, 200);
                                        setTimeout(restoreScroll, 500);
                                        // If state is older than 5 min, only update sync status right away without overwriting this.articles or resetting scroll
                                        if (age > 5 * 60 * 1000) {
                                            const bgRefresh = () => this.fetchSyncStatus();
                                            if ('requestIdleCallback' in window) requestIdleCallback(bgRefresh);
                                            else setTimeout(bgRefresh, 500);
                                        }
                                    }
                                } else {
                                    // Empty articles in cache — fetch fresh
                                    await this.fetchData();
                                    this.expandedCategories = this.categories.map(c => c.name);
                                    if (typeof this.saveState === 'function') this.saveState();
                                }
                            } catch(e) {
                                // Corrupted state, fetch fresh
                                await this.fetchData();
                                this.expandedCategories = this.categories.map(c => c.name);
                                if (typeof this.saveState === 'function') this.saveState();
                            }
                            if (restoredFromCache && !cacheMatchesSmartDefault) {
                                await this.fetchData();
                            } else if (restoredFromCache) {
                                // Paint the cached cards first, then revalidate without
                                // replacing them with a loading screen.
                                setTimeout(() => this.fetchData(false, true, true), 50);
                            }
                        } else {
                            const universalView = this.userPreferences.currentView;
                            if (universalView?.type) {
                                this.selectedFilterType = universalView.type;
                                this.selectedFilterValue = Object.prototype.hasOwnProperty.call(universalView, 'value') ? universalView.value : null;
                                window.history.replaceState(null, null, `#${this.selectedFilterType}${this.selectedFilterValue ? '/' + encodeURIComponent(this.selectedFilterValue) : ''}`);
                            }
                            await this.fetchData();
                            this.expandedCategories = this.categories.map(c => c.name);
                            if (typeof this.saveState === 'function') this.saveState();
                        }
                    }
                    if (this.isMobile) {
                        this.mobileSidebarOpen = false;
                    }
                    setTimeout(() => {
                        if (this.articles && this.articles.length > 0) {
                            this.prefetchArticlesList(this.articles.slice(0, 5), true);
                        }
                    }, 600);
                    
                    this.startServerEvents();

                    /*
                     * Emergency reconciliation only.
                     * Normal updates arrive through /api/events.
                     */
                    this.serverEventsFallbackTimer =
                        setInterval(
                            () => {
                                if (
                                    !document.hidden &&
                                    !this.serverEventsConnected
                                ) {
                                    this.syncUserStatesInBackground();
                                }
                            },
                            5 * 60 * 1000
                        );

                    // Background poll for debug stats (quota warning)
                    this.fetchGeminiDebugStats();
                    setInterval(
                        () => {
                            if (
                                !document.hidden &&
                                !this.geminiStatusOpen
                            ) {
                                this.fetchGeminiDebugStats();
                            }
                        },
                        5 * 60 * 1000
                    );

                    // RETURN_TAB_SCROLL_FIX_V1
                    //
                    // A normal Chrome tab switch preserves the live DOM and its
                    // scroll position. Never restore a saved scroll position on
                    // visibilitychange: scrollTop=0 is a valid position and may
                    // briefly be reported while the tab becomes visible.
                    //
                    // Snapshot the current value, including zero, when leaving.
                    // Full reload/tab-eviction restoration is handled separately
                    // by the rssAppState startup restore path.
                    document.addEventListener('visibilitychange', () => {
                        const sc = document.getElementById('scroll-container');

                        if (document.hidden) {
                            if (sc) {
                                this.lastSavedScrollY = sc.scrollTop;
                            }

                            this.flushUserPreferences();

                            if (typeof this.saveState === 'function') {
                                this.saveState();
                            }
                        } else {
                            this.fetchSyncStatus();
                            this.syncUserStatesInBackground();
                            if (!this.serverEventsConnected) this.fetchContentFilterSettings();

                            // Intentionally do not write sc.scrollTop here.
                        }
                    });
                    window.addEventListener('pagehide', () => { this.flushUserPreferences(); if (typeof this.saveState === 'function') (this.saveStateNow || this.saveState).call(this); });
                    if ('onfreeze' in document) document.addEventListener('freeze', () => { if (typeof this.saveState === 'function') (this.saveStateNow || this.saveState).call(this); });
                    window.addEventListener('pageshow', (e) => {
                        if (e.persisted) {
                            // BFCache restores the live document, including its
                            // scroll position. Do not overwrite it with a saved
                            // position from another moment.
                            this.fetchSyncStatus();
                        }
                    });
                    this.fetchSyncStatus();

                    const initialRoute = this.getFilterFromHash();
                    if (this.isLoggedIn && initialRoute?.articleUrl && !this.articleOverlayOpen) {
                        await this.openArticleFromRoute(initialRoute.articleUrl);
                    }

                    // Ping backend for Forum active tab status to accelerate sync
                    setInterval(() => {
                        if (document.hidden) return;
                        
                        let isForum = false;
                        if (this.overlayArticle && this.overlayArticle.feedCategory && this.overlayArticle.feedCategory.toLowerCase().includes('forum')) {
                            isForum = true;
                        } else if (this.selectedFilterType === 'feed' && this.selectedFilterValue) {
                            const feed = this.feeds.find(f => f.url === this.selectedFilterValue);
                            if (feed && feed.category && feed.category.toLowerCase().includes('forum')) {
                                isForum = true;
                            }
                        } else if (this.selectedFilterType === 'category' && this.selectedFilterValue) {
                            if (this.selectedFilterValue.toLowerCase().includes('forum')) {
                                isForum = true;
                            }
                        }

                        if (isForum) {
                            fetch('/api/ping-active', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ isForum: true })
                            }).catch(() => {});
                        }
                    }, 30000);
                },

                async login() {
                    authGeneration++;
                    this.loginError = '';
                    window.__rssInitialDataRequest = null;
                    const res = await fetch('/api/login', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ password: this.password })
                    });
                    if (res.ok) {
                        authGeneration++;
                        this.isLoggedIn = true;
                        this.authLegacy = false;
                        this.password = '';
                        this.startServerEvents();
                        await this.fetchContentFilterSettings();
                        await this.fetchSmartSources();
                        await this.fetchData();
                        this.expandedCategories = this.categories.map(c => c.name);
                    } else if (res.status === 429) {
                        alert('Too many sign-in attempts. Try again in ' + res.headers.get('Retry-After') + ' seconds.');
                    } else if (res.status === 503 && (await res.json().catch(() => null))?.code === 'LOGIN_DISABLED') {
                        this.loginError = 'Sign-in is disabled: server has no admin password configured';
                    } else alert('Incorrect password');
                },

                async logout(everywhere = false) {
                    if (this.authLegacy) return this.showLogin();
                    const response = await fetch(everywhere ? '/api/logout-everywhere' : '/api/logout', { method: 'POST' }).catch(() => null);
                    if (response?.status === 401 && !this.isLoggedIn) return;
                    if (!response?.ok) return alert('Could not sign out. Try again.');
                    this.showLogin();
                },
        };
    }
};
