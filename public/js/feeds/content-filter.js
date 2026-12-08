// Owns feeds / content-filter on the shared Alpine component.
// Methods retain their original bodies and receive the Alpine proxy as this.
const ReaderFeedsContentFilter = {
    create() {
        return {
                contentFilterSettingsOpen: false,
                blockedKeywords: [],
                blockedKeywordsDraft: [],
                contentFilterDraftBase: [],
                savingContentFilter: false,
                contentFilterLoaded: false,
                contentFilterLoading: false,
                contentFilterLoadPromise: null,
                keywordCardsNeedReconcile: false,
                contentFilterError: '',
                contentFilterPreview: [],
                contentFilterPreviewTotal: 0,
                contentFilterPreviewKeyword: '',
                contentFilterPreviewKeywordTotals: [],
                contentFilterPreviewLoading: false,
                contentFilterPreviewError: '',
                contentFilterPreviewRequest: 0,
                contentFilterPreviewDebounce: null,

                async fetchContentFilterSettings() {
                    if (this.contentFilterLoadPromise) return this.contentFilterLoadPromise;
                    if (this.savingContentFilter) return;
                    this.contentFilterLoading = true;
                    this.contentFilterError = '';
                    const draftBeforeLoad = JSON.stringify(this.blockedKeywordsDraft);
                    const keywordsBeforeLoad = this.blockedKeywords;
                    this.contentFilterLoadPromise = (async () => {
                        try {
                            const response = await fetch('/api/content-filter-settings', { cache: 'no-store' });
                            if (!response.ok) throw new Error('Could not load saved filters. Reopen Content filters to retry.');
                            const data = await response.json();
                            if (!Array.isArray(data.keywords)) throw Error('Could not load saved filters.');
                            if (this.blockedKeywords === keywordsBeforeLoad) {
                                this.applyFeedbackKeywordList(data.keywords, data.revision);
                            }
                            this.contentFilterLoaded = true;
                            if (!this.contentFilterSettingsOpen || JSON.stringify(this.blockedKeywordsDraft) === draftBeforeLoad) {
                                this.blockedKeywordsDraft = this.normalizeBlockedKeywordDraft(this.blockedKeywords);
                                this.contentFilterDraftBase = [...this.blockedKeywords];
                            }
                        } catch (error) {
                            this.contentFilterError = error.message;
                        } finally {
                            this.contentFilterLoading = false;
                            this.contentFilterLoadPromise = null;
                        }
                    })();
                    return this.contentFilterLoadPromise;
                },

                async reconcileKeywordCards() {
                    if (!this.contentFilterLoaded) return;
                    this.keywordCardsNeedReconcile = this.isLoadingArticles || this.isLoadingMore || this.blockedKeywordMutations.length > 0;
                    if (this.keywordCardsNeedReconcile) return;
                    const generation = this.articleRequestGeneration;
                    const currentPage = this.currentPage;
                    const page = this.isMobile ? currentPage : 1;
                    const keywords = this.blockedKeywords;
                    const context = ReaderListPublication.snapshotContext(this);
                    const params = new URLSearchParams({
                        page: String(page), limit: this.isMobile ? '15' : '40', filterType: this.selectedFilterType,
                        filterValue: this.selectedFilterValue || '', hideRead: this.hideRead,
                        searchQuery: this.searchQuery || '', lean: '1', cardsOnly: '1'
                    });
                    if (this.selectedFilterType === 'smart') params.set('smartRegion', this.smartRegion);
                    try {
                        const response = await fetch(`/api/data?${params}`, { cache: 'no-store' });
                        if (!response.ok) return;
                        const result = await response.json();
                        if (!Array.isArray(result.articles) || result.rankingStale || result.viewReset ||
                            this.currentPage !== currentPage || this.isLoadingMore ||
                            this.articleRequestGeneration !== generation || this.blockedKeywords !== keywords ||
                            ReaderListPublication.snapshotContext(this) !== context) return;
                        let cards = result.articles;
                        if (!this.isMobile && currentPage > 1) {
                            const identity = article => article.clusterId || article.link;
                            const leading = new Set(cards.map(identity));
                            cards = [...cards, ...this.articles.filter(article => !leading.has(identity(article)))];
                        } else this.hasMore = Boolean(result.hasMore);
                        this.articles = ReaderListPublication.reconcile(this.articles, cards);
                        ReaderListPublication.commit(this);
                    } catch {
                        // The next page request will include the restored articles.
                    }
                },

                openContentFilterSettings() {
                    this.blockedKeywordsDraft = this.normalizeBlockedKeywordDraft(this.blockedKeywords);
                    this.contentFilterDraftBase = [...this.blockedKeywords];
                    this.contentFilterSettingsOpen = true;
                    this.mobileSidebarOpen = false;
                    if (!this.contentFilterLoaded) void this.fetchContentFilterSettings();

                    clearTimeout(this.contentFilterPreviewDebounce);
                    this.contentFilterPreviewDebounce = null;

                    // Obsolete any preview request already in flight.
                    this.contentFilterPreviewRequest++;

                    this.contentFilterPreview = [];
                    this.contentFilterPreviewTotal = 0;
                    this.contentFilterPreviewKeywordTotals = [];
                    this.contentFilterPreviewKeyword = '';
                    this.contentFilterPreviewError = '';
                    this.contentFilterPreviewLoading = false;
                },

                draftBlockedKeywords() {
                    return this.normalizeBlockedKeywordDraft(this.blockedKeywordsDraft);
                },

                normalizeBlockedKeywordDraft(values) {
                    const byKey = new Map();
                    for (const value of ReaderSmartFeedback.savedList(values)) {
                        const key = ReaderSmartFeedback.plain(value);
                        if (key && (!byKey.has(key) || value === key)) byKey.set(key, value);
                    }
                    return [...byKey.values()];
                },

                scheduleContentFilterPreview(keyword = '') {
                    const keywords = this.draftBlockedKeywords();
                    const key = ReaderSmartFeedback.plain(keyword);
                    this.contentFilterPreviewKeyword = keywords.find(value => ReaderSmartFeedback.plain(value) === key)
                        || keywords[keywords.length - 1] || '';

                    /*
                     * Do not automatically scan articles after editing.
                     * Add/edit/remove operations remain entirely local.
                     */
                    clearTimeout(this.contentFilterPreviewDebounce);
                    this.contentFilterPreviewDebounce = null;

                    // Cancel/obsolete previous async preview responses.
                    this.contentFilterPreviewRequest++;

                    this.contentFilterPreview = [];
                    this.contentFilterPreviewTotal = 0;
                    this.contentFilterPreviewKeywordTotals = [];
                    this.contentFilterPreviewError = '';
                    this.contentFilterPreviewLoading = false;
                },

                addContentFilterKeyword(input) {
                    // CONTENT_FILTER_KEYWORD_UI_V4
                    const value =
                        ReaderSmartFeedback.savedSpelling(
                            input.value
                        );

                    /*
                     * Enter followed by blur can call this twice.
                     * Empty input means the phrase was already committed.
                     */
                    if (!value) {
                        return;
                    }

                    this.blockedKeywordsDraft =
                        this.normalizeBlockedKeywordDraft([...this.blockedKeywordsDraft, value]);

                    input.value = '';

                    this.scheduleContentFilterPreview(value);
                },

                editContentFilterKeyword(index, input) {
                    const value =
                        ReaderSmartFeedback.savedSpelling(
                            input.value
                        );

                    if (value) {
                        this.blockedKeywordsDraft.splice(
                            index,
                            1,
                            value
                        );
                    } else {
                        this.blockedKeywordsDraft.splice(
                            index,
                            1
                        );
                    }

                    this.blockedKeywordsDraft =
                        this.normalizeBlockedKeywordDraft(
                            this.blockedKeywordsDraft
                        );

                    this.scheduleContentFilterPreview(value);
                },

                removeContentFilterKeyword(index) {
                    this.blockedKeywordsDraft.splice(index, 1);
                    this.blockedKeywordsDraft = this.normalizeBlockedKeywordDraft(this.blockedKeywordsDraft);
                    this.scheduleContentFilterPreview();
                },

                contentFilterPreviewCount(keyword) {
                    const key = ReaderSmartFeedback.plain(keyword);
                    return this.contentFilterPreviewKeywordTotals.find(item => ReaderSmartFeedback.plain(item.keyword) === key)?.total || 0;
                },

                selectContentFilterPreviewKeyword(keyword) {
                    const normalized =
                        ReaderSmartFeedback.savedSpelling(
                            keyword
                        );

                    if (!normalized) {
                        return;
                    }

                    /*
                     * Always check on click, even when this phrase was
                     * already selected. This also acts as manual refresh.
                     */
                    this.contentFilterPreviewKeyword =
                        normalized;

                    this.fetchContentFilterPreview();
                },

                async fetchContentFilterPreview(append = false) {
                    if (append && this.contentFilterPreviewLoading) return;
                    const keywords = this.draftBlockedKeywords();
                    const requestId = ++this.contentFilterPreviewRequest;
                    if (!keywords.length) {
                        this.contentFilterPreview = [];
                        this.contentFilterPreviewTotal = 0;
                        this.contentFilterPreviewKeyword = '';
                        this.contentFilterPreviewKeywordTotals = [];
                        this.contentFilterPreviewError = '';
                        this.contentFilterPreviewLoading = false;
                        return;
                    }
                    const selectedKey = ReaderSmartFeedback.plain(this.contentFilterPreviewKeyword);
                    this.contentFilterPreviewKeyword = keywords.find(keyword => ReaderSmartFeedback.plain(keyword) === selectedKey) || keywords[keywords.length - 1];
                    const offset = append ? this.contentFilterPreview.length : 0;
                    if (!append) {
                        this.contentFilterPreview = [];
                        this.contentFilterPreviewTotal = 0;
                    }
                    this.contentFilterPreviewLoading = true;
                    this.contentFilterPreviewError = '';
                    try {
                        const response = await fetch('/api/content-filter-preview', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ keywords, selectedKeyword: this.contentFilterPreviewKeyword, offset, limit: 50 })
                        });
                        if (!response.ok) throw new Error('Could not check affected articles');
                        const data = await response.json();
                        if (requestId !== this.contentFilterPreviewRequest) return;
                        const matches = Array.isArray(data.matches) ? data.matches : [];
                        this.contentFilterPreview = append ? [...this.contentFilterPreview, ...matches] : matches;
                        this.contentFilterPreviewTotal = Number(data.total) || 0;
                        const returnedKey = ReaderSmartFeedback.plain(data.selectedKeyword);
                        this.contentFilterPreviewKeyword = keywords.find(keyword => ReaderSmartFeedback.plain(keyword) === returnedKey)
                            || this.contentFilterPreviewKeyword;
                        this.contentFilterPreviewKeywordTotals = Array.isArray(data.keywordTotals) ? data.keywordTotals : [];
                    } catch (error) {
                        if (requestId === this.contentFilterPreviewRequest) this.contentFilterPreviewError = error.message;
                    } finally {
                        if (requestId === this.contentFilterPreviewRequest) this.contentFilterPreviewLoading = false;
                    }
                },

                async saveContentFilterSettings() {
                    if (this.savingContentFilter || this.contentFilterLoading || !this.contentFilterLoaded) return;
                    const keywords = this.draftBlockedKeywords();
                    this.savingContentFilter = true;
                    this.contentFilterError = '';
                    clearTimeout(this.contentFilterPreviewDebounce);
                    this.contentFilterPreviewRequest++;
                    try {
                        const base = this.contentFilterDraftBase;
                        const baseKeys = new Set(base.map(ReaderSmartFeedback.plain));
                        const draftKeys = new Set(keywords.map(ReaderSmartFeedback.plain));
                        const add = keywords.filter(keyword => !baseKeys.has(ReaderSmartFeedback.plain(keyword)));
                        const remove = base.filter(keyword => !draftKeys.has(ReaderSmartFeedback.plain(keyword)));
                        if (add.length || remove.length) await this.changeContentFilterKeywords({ add, remove });
                        this.blockedKeywordsDraft = this.normalizeBlockedKeywordDraft(this.blockedKeywords);
                        this.contentFilterSettingsOpen = false;
                    } catch (error) {
                        this.contentFilterError = error.message;
                        this.contentFilterSettingsOpen = true;
                    } finally {
                        this.savingContentFilter = false;
                    }
                },
        };
    }
};
