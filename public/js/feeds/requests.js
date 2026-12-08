// Owns article-list requests, cancellation and page-preserving revalidation.
const ReaderFeedRequests = {
    retryRanking(app, generation, attempt, keepVisible) {
        const delay = Math.min(60000, 3000 * 2 ** attempt);
        let timer;
        const cancel = () => {
            clearTimeout(timer);
            document.removeEventListener('visibilitychange', onVisible);
        };
        const onVisible = () => {
            if (document.hidden) return;
            cancel();
            if (generation === app.articleRequestGeneration) void app.fetchData(false, false, keepVisible, attempt + 1);
        };
        app._cancelRankingRetry = cancel;
        timer = setTimeout(() => {
            if (document.hidden) document.addEventListener('visibilitychange', onVisible);
            else onVisible();
        }, delay);
    },
async fetchData(isLoadMore = false, skipPageReset = false, keepVisible = false, rankingRetryAttempt = 0) {
                    // Background revalidation must neither reset the page nor supersede navigation.
                    if (keepVisible && (this.isLoadingMore || this.isLoadingArticles)) return { skipped: true };
                    this._cancelRankingRetry?.();
                    this._cancelRankingRetry = null;
                    if (!rankingRetryAttempt) this.rankingPending = false;
                    if (!keepVisible) ReaderPrefetchLifecycle.cancel(this);
                    if (keepVisible) skipPageReset = true;
                    const feedPageTransaction = ReaderFeedPageSession.begin(this, isLoadMore, skipPageReset, keepVisible);
                    if (this.selectedFilterType === 'smart') {
                        this.selectedFilterValue = this.normalizeSmartDestination(this.selectedFilterValue);
                        this.smartRegion = this.selectedFilterValue.endsWith('_vietnam') ? 'vietnam' : 'global';
                        const route = this.getFilterFromHash();
                        const suffix = route?.articleUrl ? '?article=' + encodeURIComponent(route.articleUrl) : '';
                        window.history.replaceState(window.history.state, '', '#smart/' + this.selectedFilterValue + suffix);
                    }
                    const retainPublication = ReaderListPublication.retains(this);
                    const requestGeneration = ++this.articleRequestGeneration;
                    this.articleListError = '';
                    this._lastArticlePageResult = { pending: true };
                    if (!isLoadMore && !keepVisible) this.prefetchQueue = [];
                    this._articleListAbort?.abort();
                    const listController = typeof AbortController === 'function' ? new AbortController() : null;
                    this._articleListAbort = listController;
                    if (!isLoadMore && !skipPageReset) {
                        this.currentPage = 1;
                    }
                    if (!isLoadMore) {
                        this.isLoadingArticles = true;
                        this.loadingArticleStatus = 'Connecting to server...';
                        if (!keepVisible && !retainPublication) this.articles = [];
                        
                        if (this._connectTimer) clearInterval(this._connectTimer);
                        let connectWaitTime = 0;
                        this._connectTimer = setInterval(() => {
                            connectWaitTime += 500;
                            // Only update if we are still in the pre-download phase
                            if (!this.loadingArticleStatus || this.loadingArticleStatus.startsWith('Downloading') || this.loadingArticleStatus.startsWith('Processing')) {
                                clearInterval(this._connectTimer);
                                return;
                            }
                            if (connectWaitTime === 1000) {
                                this.loadingArticleStatus = 'Reading database into memory...';
                            } else if (connectWaitTime === 2000) {
                                this.loadingArticleStatus = 'Filtering and sorting articles...';
                            } else if (connectWaitTime === 3500) {
                                this.loadingArticleStatus = 'Almost there, preparing response...';
                            } else if (connectWaitTime > 5000 && connectWaitTime % 1000 === 0) {
                                this.loadingArticleStatus = `Still processing... (${connectWaitTime/1000}s)`;
                            }
                        }, 500);
                    }

                    const requestedPage = this.currentPage;
                    let timedOut = false;
                    const timeout = setTimeout(() => { timedOut = true; listController?.abort(); }, 30000);
                    const pageLimit = this.isMobile ? 15 : 40;
                    const params = new URLSearchParams({
                        page: this.currentPage,
                        limit: pageLimit,
                        filterType: this.selectedFilterType,
                        filterValue: this.selectedFilterValue || '',
                        hideRead: this.hideRead,
                        searchQuery: this.searchQuery || ''
                    });
                    if (this.selectedFilterType === 'smart' && this.smartClusterVersion && (isLoadMore || (skipPageReset && requestedPage > 1) || this._preserveSmartVersionCall)) {
                        params.set('smartVersion', this.smartClusterVersion);
                    }
                    this._preserveSmartVersionCall = false;
                    if ((isLoadMore || (skipPageReset && this.currentPage > 1)) && this.smartViewToken) params.set('smartView', this.smartViewToken);
                    if (this.selectedFilterType === 'smart') {
                        params.set('smartRegion', this.smartRegion);
                    }
                    // The user-preference and recent-read maps are ~85% of a list payload
                    // and unchanged by navigation; ask the server to omit them once held.
                    if (this._fullStateLoaded && (isLoadMore || !keepVisible)) params.set('lean', '1');
                    params.append('_t', Date.now().toString());

                    try {
                        const earlyRequest = window.__rssInitialDataRequest;
                        const canUseEarlyRequest = !isLoadMore && !keepVisible && this.currentPage === 1 &&
                            earlyRequest &&
                            earlyRequest.limit === String(pageLimit) &&
                            earlyRequest.filterType === this.selectedFilterType &&
                            earlyRequest.filterValue === (this.selectedFilterValue || '') &&
                            earlyRequest.hideRead === String(this.hideRead) &&
                            !this.searchQuery;
                        let res = null;
                        if (canUseEarlyRequest) {
                            window.__rssInitialDataRequest = null;
                            res = await earlyRequest.promise;
                        }
                        const requestOptions = ReaderFeedPageSession.request(params, feedPageTransaction, { signal: listController?.signal });
                        if (!res) res = await fetch(`/api/data?${params.toString()}`, requestOptions);
                        if (requestGeneration !== this.articleRequestGeneration) {
                            await res.body?.cancel();
                            return;
                        }
                        if (res.ok) {
                            if (!isLoadMore) this.loadingArticleStatus = 'Downloading data...';
                            
                            let data;
                            if (res.body && window.ReadableStream) {
                                const contentLength = res.headers.get('content-length');
                                const total = contentLength ? parseInt(contentLength, 10) : 0;
                                let loaded = 0;
                                const reader = res.body.getReader();
                                const chunks = [];
                                while(true) {
                                    const {done, value} = await reader.read();
                                    if (done) break;
                                    chunks.push(value);
                                    loaded += value.length;
                                    if (!isLoadMore) {
                                        if (total) {
                                            this.loadingArticleStatus = `Downloading data... ${Math.round(loaded/total*100)}%`;
                                        } else {
                                            this.loadingArticleStatus = `Downloading data... ${(loaded/1024).toFixed(1)} KB`;
                                        }
                                    }
                                }
                                if (!isLoadMore) this.loadingArticleStatus = 'Processing...';
                                let position = 0;
                                let result = new Uint8Array(loaded);
                                for(let chunk of chunks) {
                                    result.set(chunk, position);
                                    position += chunk.length;
                                }
                                const text = new TextDecoder("utf-8").decode(result);
                                data = JSON.parse(text);
                            } else {
                                data = await res.json();
                                if (!isLoadMore) this.loadingArticleStatus = 'Processing...';
                            }
                            
                            if (requestGeneration !== this.articleRequestGeneration) return;
                            if (data.rankingVersion === null && data.rankingStale) {
                                ReaderFeedPageSession.rollback(this, feedPageTransaction);
                                this.rankingPending = true;
                                if (!isLoadMore && rankingRetryAttempt < 8) {
                                    ReaderFeedRequests.retryRanking(this, requestGeneration, rankingRetryAttempt, keepVisible);
                                } else this.articleListError = 'Stories are still being ranked.';
                                return { pending: true };
                            }
                            this.rankingPending = false;
                            if (ReaderFeedPageSession.exhausted(this, feedPageTransaction, data)) return { exhausted: true };
                            this.smartViewToken = data.smartViewToken || '';

                            if (data.viewReset && (isLoadMore || requestedPage > 1)) {
                                // An expired view is not the next page. Keep the reader's position.
                                this.hasMore = false;
                                return { reset: true };
                            }
                            if (data.viewReset) { isLoadMore = false; this.currentPage = 1; }
                            const previousCount = this.articles.length;
                            if (isLoadMore) {
                                const existingLinks = new Set(this.articles.map(a => a.link));
                                let newUniqueArticles = (data.articles || []).filter(a => !existingLinks.has(a.link));
                                if (this.hideRead && !['recent', 'saved', 'board'].includes(this.selectedFilterType)) {
                                    newUniqueArticles = newUniqueArticles.filter(a => !this.hasArticleState('readStates', a));
                                }
                                this.articles = [...this.articles, ...newUniqueArticles];
                            } else {
                                if (data.feeds) this.feeds = data.feeds;
                                this.readStates = new Set([...(data.readStates || []), ...this.pendingReadLinks].filter(link => !this.pendingUnreadLinks.has(this.normalizeStateLink(link))));
                                if (data.recentReadAt) {
                                    const localPending = Object.fromEntries([...this.pendingRecentReadLinks].map(link => [link, this.recentReadAt[link] || Date.now()]));
                                    this.recentReadAt = { ...data.recentReadAt, ...localPending };
                                }
                                this.savedStates = this.applyPendingStateMutations('savedStates', data.savedStates || []);
                                this.boardStates = this.applyPendingStateMutations('boardStates', data.boardStates || []);
                                // The server is authoritative. Merging with an old browser snapshot
                                // kept removed entries forever and made the sidebar count drift.
                                this.hiddenStates = this.applyPendingStateMutations('hiddenStates', data.hiddenStates || []);
                                this.mergeHiddenStateAliases?.();
                                
                                let newArticles = data.articles || [];
                                if (this.hideRead && !['recent', 'saved', 'board'].includes(this.selectedFilterType)) {
                                    newArticles = newArticles.filter(a => !this.hasArticleState('readStates', a));
                                }
                                if (keepVisible && this.articles.length > 0) {
                                    // A cache revalidation must not reorder, remove, or insert cards
                                    // while the user is reading. Merge fresh fields into the exact
                                    // visible list and leave membership/order for an explicit refresh.
                                    const refreshedByIdentity = new Map();
                                    for (const refreshed of newArticles) {
                                        for (const key of [refreshed.feedPageKey, refreshed.id, refreshed.guid, refreshed.originalLink, refreshed.link]) {
                                            if (key) refreshedByIdentity.set(String(key), refreshed);
                                        }
                                    }
                                    this.articles = this.articles.map(existing => {
                                        const refreshed = [existing.feedPageKey, existing.id, existing.guid, existing.originalLink, existing.link]
                                            .map(key => key ? refreshedByIdentity.get(String(key)) : null)
                                            .find(Boolean);
                                        // Row keys belong to the article object. Keep that object
                                        // so Alpine updates bindings without remounting its photo.
                                        return refreshed ? Object.assign(existing, refreshed) : existing;
                                    });
                                } else {
                                    this.hideTooltip();
                                    this.articles = retainPublication ? ReaderListPublication.reconcile(this.articles, newArticles) : newArticles;
                                }
                                
                                const incomingPreferences = data.userPreferences || (this._fullStateLoaded ? this.userPreferences : {});
                                if (data.userPreferences) this._fullStateLoaded = true;
                                this.userPreferences = { ...incomingPreferences, ...this.pendingPreferences };
                                this.userPreferences.boardFolders = [...new Set(['cache', ...(this.userPreferences.boardFolders || [])])];
                                this.userPreferences.boardFolderMappings = this.userPreferences.boardFolderMappings || {};
                                if (data.categoryOrder) this.categoryOrder = data.categoryOrder;
                                if (data.unreadCounts) this.unreadCounts = data.unreadCounts;
                                if (data.smartClusterVersion) {
                                    this.smartClusterVersion = data.smartClusterVersion;
                                }
                            }
                            this.hasMore = data.hasMore !== undefined ? data.hasMore : false;
                            const matchingVersion = Number(res.headers?.get?.('X-Keyword-Matching-Version')) || 0;
                            if ((keepVisible || isLoadMore) && previousCount && this.articleKeywordMatchingVersion !== matchingVersion) {
                                this.articleKeywordMatchingVersion = 0;
                            } else {
                                this.articleKeywordMatchingVersion = matchingVersion;
                            }
                            ReaderFeedPageSession.accept(this, feedPageTransaction, data);
                            const result = { ok: true, page: requestedPage, added: isLoadMore ? this.articles.length - previousCount : this.articles.length };
                            this._lastArticlePageResult = result;
                            ReaderListPublication.commit(this);
                            if (this.articles.length && typeof this.saveState === 'function') this.saveState();
                            if (!isLoadMore && this.articles && this.articles.length > 0) {
                                setTimeout(() => {
                                    if (requestGeneration === this.articleRequestGeneration) this.prefetchArticlesList(this.articles.slice(0, 10), true);
                                }, 250);
                            }
                            return result;
                        }
                        throw Object.assign(new Error(`Server returned HTTP ${res.status}`), { status: res.status });
                    } catch (e) {
                        if (requestGeneration !== this.articleRequestGeneration) return { cancelled: true };
                        ReaderFeedPageSession.rollback(this, feedPageTransaction);
                        if (e?.name !== 'AbortError') console.error("Failed to load data:", e);
                        if (!timedOut && e?.name === 'AbortError') return { cancelled: true };
                        this.articleListError = timedOut
                            ? 'Loading took too long. Please try again.'
                            : e?.status ? `The server could not load these articles (HTTP ${e.status}). Please try again.`
                            : 'Could not connect to load these articles. Check your connection and try again.';
                        const result = { failed: true, reason: timedOut ? 'timeout' : e?.status ? 'server' : 'network' };
                        this._lastArticlePageResult = result;
                        return result;
                    } finally {
                        clearTimeout(timeout);
                        if (requestGeneration === this.articleRequestGeneration) {
                            this._articleListAbort = null;
                            clearInterval(this._connectTimer);
                            if (!isLoadMore) this.isLoadingArticles = false;
                            if (this.keywordCardsNeedReconcile && !this.isLoadingMore) void this.reconcileKeywordCards();
                        }
                    }
                }
};
