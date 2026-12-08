// "Not interested" popup for Stories. It suggests keywords typical of the story (computed on the
// server, no AI), lets the reader type their own, and adds the chosen ones to Content filters
// (blockedArticleKeywords). With nothing chosen it hides just this story, as the Hide button does.
const ReaderSmartFeedback = {
    suggestionTimeoutMs: 12000,
    toastMs: 12000,
    maxKeywords: 12,
    maxKeywordLength: 80,
    fields: ['title', 'subtitle', 'subheadline', 'description', 'excerpt', 'summary', 'contentSnippet', 'content'],
    // Mirror normalizeBlockedText on the server, including one pass of HTML entity decoding.
    plain(value) {
        let text = String(value || '').replace(/<[^>]+>/g, ' ');
        if (text.includes('&')) {
            const decoder = ReaderSmartFeedback.entityDecoder ??= document.createElement('textarea');
            // Pass only character references to the HTML parser, so all other text stays literal.
            text = text.replace(/&(?:#[xX][\da-fA-F]+;?|#\d+;?|[a-zA-Z][a-zA-Z\d]*;?)/g, reference => {
                decoder.innerHTML = reference;
                return decoder.textContent;
            });
        }
        return ReaderVietnameseText.canonicalize(text.replace(/\s+/g, ' ').trim().toLowerCase());
    },
    savedList(values) {
        // Keep the spellings acknowledged by the server for exact v1 removals
        // against versions that still store each spelling separately.
        return [...new Set(values.map(ReaderSmartFeedback.savedSpelling).filter(Boolean))];
    },
    savedSpelling(value) {
        return String(value || '').normalize('NFC').toLowerCase().trim();
    },
    keyword(value) {
        return String(value || '').normalize('NFC').replace(/\s+/g, ' ').trim().toLocaleLowerCase('vi-VN').slice(0, ReaderSmartFeedback.maxKeywordLength);
    },
    texts: new WeakMap(),
    textsOf(article) {
        const values = ReaderSmartFeedback.fields.map(field => article[field]);
        let cached = ReaderSmartFeedback.texts.get(article);
        if (!cached || values.some((value, index) => value !== cached.values[index])) {
            cached = { values, texts: values.map(ReaderSmartFeedback.plain).filter(Boolean) };
            ReaderSmartFeedback.texts.set(article, cached);
        }
        return cached.texts;
    },
    matches(article, keywords) {
        return !!keywords.length && ReaderSmartFeedback.textsOf(article).some(text => keywords.some(keyword => text.includes(keyword)));
    },
    storyHidden(article, keywords) {
        if (!article || !keywords.length) return false;
        const leadTexts = article.contentFilterLeadTexts;
        if (!leadTexts) return ReaderSmartFeedback.matches(article, keywords);
        if (leadTexts.some(text => {
            const key = ReaderVietnameseText.canonicalizeNfc(text);
            return keywords.some(keyword => key.includes(keyword));
        })) return true;
        // A manual hide has already removed the stored lead from this card.
        return ReaderSmartFeedback.matches(article, keywords)
            && (article.relatedArticles || []).every(member => ReaderSmartFeedback.matches(member, keywords));
    },

    projections: new WeakMap(),
    projectStory(article, keywords) {
        const related = article.relatedArticles;
        if (!keywords.length || !related?.length) return article;
        const cached = ReaderSmartFeedback.projections.get(article);
        const signature = JSON.stringify(keywords);
        if (cached?.signature === signature && cached.related === related) return cached.result;
        const members = related.filter(member => !ReaderSmartFeedback.matches(member, keywords));
        let result = article;
        if (members.length !== related.length) {
            const lead = article.contentFilterLeadTexts && ReaderSmartFeedback.matches(article, keywords)
                ? members.shift() : article;
            if (lead) {
                const sources = [...new Set([lead.feedTitle, ...members.map(member => member.feedTitle)].filter(Boolean))];
                result = { ...article, ...lead, clusterId: article.clusterId,
                    relatedArticles: members, clusterCount: members.length + 1, sources, sourceCount: sources.length };
            }
        }
        ReaderSmartFeedback.projections.set(article, { signature, related, result });
        return result;
    },

    create() {
        let suggestionRequest = null, toastTimer = null;
        let keywordSaveTail;
        return {
            feedbackSession: null, feedbackBusy: false, feedbackMessage: '', feedbackToast: null,
            feedbackFailures: [], feedbackUndoBusy: false,
            feedbackPosition: '', feedbackReturnFocus: null,
            blockedKeywordMutations: [], blockedKeywordRevision: null,

            openSmartFeedback(article, event) {
                if (this.selectedFilterType !== 'smart') return;
                this.cancelSmartFeedback();
                this.feedbackReturnFocus = event?.currentTarget;
                const bounds = event?.currentTarget?.getBoundingClientRect();
                const left = Math.max(12, Math.min(window.innerWidth - 452, (bounds?.right || window.innerWidth / 2) - 430));
                const top = Math.max(12, Math.min(window.innerHeight - 560, (bounds?.bottom || 90) + 8));
                this.feedbackPosition = `left:${left}px;top:${top}px`;
                this.feedbackSession = { token: crypto.randomUUID(), article, chips: [], input: '', loading: true, failed: false };
                this.feedbackMessage = '';
                this.$nextTick(() => document.querySelector('#smart-feedback-picker .feedback-input')?.focus());
                this.loadFeedbackSuggestions(this.feedbackSession);
            },
            async loadFeedbackSuggestions(session) {
                const controller = new AbortController();
                suggestionRequest?.abort();
                suggestionRequest = controller;
                const timer = setTimeout(() => controller.abort(), ReaderSmartFeedback.suggestionTimeoutMs);
                try {
                    const { link, originalLink, clusterId } = session.article;
                    const query = new URLSearchParams({ link: link || '' });
                    if (clusterId) query.set('clusterId', clusterId);
                    if (originalLink && originalLink !== link) query.set('originalLink', originalLink);
                    const response = await fetch('/api/content-filters/suggest?' + query, { signal: controller.signal, cache: 'no-store' });
                    if (!response.ok) throw new Error('Could not load suggestions.');
                    const data = await response.json();
                    if (this.feedbackSession?.token !== session.token) return;
                    const known = new Set([...this.blockedKeywords, ...session.chips.map(chip => chip.keyword)].map(ReaderSmartFeedback.plain));
                    const suggested = (data.suggestions || []).map(item => ReaderSmartFeedback.keyword(item.keyword)).filter(keyword => {
                        const key = ReaderSmartFeedback.plain(keyword);
                        if (!key || known.has(key)) return false;
                        known.add(key);
                        return true;
                    });
                    session.chips = [...suggested.map(keyword => ({ keyword, typed: false, selected: false })), ...session.chips];
                    if (!suggested.length && !session.chips.length) this.feedbackMessage = 'No suggestions for this story. Type your own words below.';
                } catch (error) {
                    if (this.feedbackSession?.token === session.token) {
                        session.failed = true;
                        this.feedbackMessage = 'Could not load suggestions. You can still type your own words below.';
                    }
                } finally {
                    clearTimeout(timer);
                    if (suggestionRequest === controller) suggestionRequest = null;
                    if (this.feedbackSession?.token === session.token) session.loading = false;
                }
            },
            cancelSmartFeedback() {
                if (this.feedbackBusy === 'apply') return;
                suggestionRequest?.abort();
                suggestionRequest = null;
                this.feedbackSession = null;
                this.feedbackBusy = false;
                this.feedbackMessage = '';
                this.feedbackReturnFocus?.focus?.();
                this.feedbackReturnFocus = null;
            },
            feedbackContextChanged() {
                if (this.feedbackSession) this.cancelSmartFeedback();
            },
            toggleFeedbackChip(chip) {
                if (this.feedbackBusy) return;
                chip.selected = !chip.selected;
                this.feedbackMessage = '';
            },
            // Turns typed text (comma separated) into selected chips. Returns how many were added or re-selected.
            addFeedbackInput() {
                const session = this.feedbackSession;
                if (!session || this.feedbackBusy) return 0;
                let count = 0;
                for (const part of String(session.input || '').split(',')) {
                    const keyword = ReaderSmartFeedback.keyword(part);
                    if (!keyword) continue;
                    const key = ReaderSmartFeedback.plain(keyword);
                    const existing = session.chips.find(chip => ReaderSmartFeedback.plain(chip.keyword) === key);
                    if (existing) { existing.selected = true; count++; continue; }
                    if (session.chips.filter(chip => chip.typed).length >= ReaderSmartFeedback.maxKeywords) {
                        this.feedbackMessage = `You can add up to ${ReaderSmartFeedback.maxKeywords} words at a time.`;
                        break;
                    }
                    session.chips.push({ keyword, typed: true, selected: true });
                    count++;
                }
                session.input = '';
                if (count) this.feedbackMessage = '';
                return count;
            },
            onFeedbackInputKeydown(event) {
                if (event.key === 'Enter' || event.key === ',') {
                    event.preventDefault();
                    this.addFeedbackInput();
                }
            },
            removeFeedbackChip(chip) {
                const session = this.feedbackSession;
                if (session && !this.feedbackBusy) session.chips = session.chips.filter(item => item !== chip);
            },
            get feedbackKeywords() {
                const session = this.feedbackSession;
                if (!session) return [];
                const chosen = session.chips.filter(chip => chip.selected).map(chip => chip.keyword);
                // Text typed but not yet added still counts when the reader confirms.
                for (const part of String(session.input || '').split(',')) {
                    const keyword = ReaderSmartFeedback.keyword(part);
                    if (keyword && !chosen.includes(keyword)) chosen.push(keyword);
                }
                return chosen;
            },
            get feedbackPreviewText() {
                const keywords = this.feedbackKeywords.map(ReaderSmartFeedback.plain).filter(Boolean);
                if (!keywords.length) return '';
                const blocked = this.effectiveBlockedKeywordTokens();
                let hiddenStories = 0, partialStories = 0, hiddenMembers = 0;
                for (const article of this.articles || []) {
                    if (this.isSmartFeedbackHidden(article, blocked)) continue;
                    if (ReaderSmartFeedback.storyHidden(article, keywords)) {
                        hiddenStories++;
                        continue;
                    }
                    const related = Array.isArray(article.relatedArticles) ? article.relatedArticles : [];
                    const members = article.contentFilterLeadTexts ? [article, ...related] : related;
                    const matches = members.filter(member => member && ReaderSmartFeedback.matches(member, keywords)).length;
                    if (matches) {
                        partialStories++;
                        hiddenMembers += matches;
                    }
                }
                const full = `${hiddenStories} ${hiddenStories === 1 ? 'story' : 'stories'} in view would be hidden`;
                if (!partialStories) return full;
                const articles = `${hiddenMembers} matching ${hiddenMembers === 1 ? 'article' : 'articles'}`;
                const stories = partialStories === 1 ? 'a story' : `${partialStories} stories`;
                return `${full}. ${articles} would be removed from ${stories} with other coverage.`;
            },
            get feedbackConfirmLabel() {
                return this.feedbackKeywords.length ? 'Apply content filters' : 'Hide this story';
            },

            applyFeedbackKeywordList(keywords, revision) {
                if (Number.isInteger(revision)) {
                    if (this.blockedKeywordRevision !== null && this.blockedKeywordRevision > revision) return;
                    this.blockedKeywordRevision = revision;
                }
                const previous = this.blockedKeywords;
                const next = ReaderSmartFeedback.savedList(keywords);
                if (previous.length === next.length && previous.every((keyword, index) => keyword === next[index])) return;
                this.blockedKeywords = next;
                if (!this.contentFilterSettingsOpen) this.blockedKeywordsDraft = [...next];
                const current = new Set(this.blockedKeywords.map(ReaderSmartFeedback.plain));
                if (previous.some(keyword => !current.has(ReaderSmartFeedback.plain(keyword)))) {
                    void this.reconcileKeywordCards?.();
                }
            },
            effectiveBlockedKeywordTokens() {
                const keywords = new Set(this.blockedKeywords.map(ReaderSmartFeedback.plain).filter(Boolean));
                for (const { add, remove } of this.blockedKeywordMutations) {
                    for (const keyword of remove) keywords.delete(ReaderSmartFeedback.plain(keyword));
                    for (const keyword of add) {
                        const key = ReaderSmartFeedback.plain(keyword);
                        if (key) keywords.add(key);
                    }
                }
                return [...keywords];
            },
            changeContentFilterKeywords({ add = [], remove = [] }) {
                const queued = this.blockedKeywordMutations.length > 0;
                this.blockedKeywordMutations.push({ add, remove });
                const save = () => this.saveKeywordDelta({ add, remove });
                const result = queued ? keywordSaveTail.then(save) : save();
                keywordSaveTail = result.catch(() => {});
                return result;
            },
            async saveKeywordDelta({ add, remove }) {
                try {
                    // Use the acknowledged spelling on older servers with exact v1 deduplication.
                    const saved = new Map(this.blockedKeywords.map(keyword => [ReaderSmartFeedback.plain(keyword), keyword]));
                    const additions = [...new Set(add.map(keyword => saved.get(ReaderSmartFeedback.plain(keyword)) || keyword))];
                    const response = await fetch('/api/content-filter-settings/changes/v1', {
                        method: 'POST', headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ add: additions, remove, tonePlacement: true }), keepalive: true
                    });
                    if (response.status === 404 || response.status === 405) {
                        throw Error('Could not save filters. This server is still updating. Please try again.');
                    }
                    const result = response.ok || response.status === 409 ? await response.json().catch(() => null) : null;
                    if (response.status === 409 && result?.error) throw Error(result.error);
                    if (!response.ok || result?.version !== 1 || result.ok !== true ||
                        !Array.isArray(result.keywords) || !result.keywords.every(keyword => typeof keyword === 'string') ||
                        !Array.isArray(result.added)) throw Error('Could not save filters. Please try again.');
                    this.applyFeedbackKeywordList(result.keywords, result.revision);
                    return result;
                } finally {
                    this.blockedKeywordMutations.shift();
                    if (!this.blockedKeywordMutations.length && this.keywordCardsNeedReconcile) void this.reconcileKeywordCards();
                }
            },
            showFeedbackToast(toast) {
                clearTimeout(toastTimer);
                this.feedbackToast = toast;
                const activeToast = this.feedbackToast;
                toastTimer = setTimeout(() => { if (this.feedbackToast === activeToast) this.feedbackToast = null; }, ReaderSmartFeedback.toastMs);
            },
            dismissFeedbackToast() {
                clearTimeout(toastTimer);
                this.feedbackToast = null;
            },
            async confirmSmartFeedback() {
                const session = this.feedbackSession;
                if (!session || this.feedbackBusy) return;
                this.addFeedbackInput();
                const keywords = this.feedbackKeywords;
                const article = session.article;
                if (keywords.length) {
                    this.cancelSmartFeedback();
                    return this.applySmartFeedbackKeywords(keywords);
                }
                this.feedbackBusy = 'apply';
                try {
                    if (!this.hasArticleState('hiddenStates', article)) await this.toggleState('hiddenStates', article);
                    this.feedbackBusy = false;
                    this.cancelSmartFeedback();
                    this.showFeedbackToast({ kind: 'story', article: { link: article.link, originalLink: article.originalLink }, message: 'Story hidden.' });
                } catch (error) {
                    this.feedbackBusy = false;
                    this.feedbackMessage = error.message || 'Could not save. Please try again.';
                }
            },
            async applySmartFeedbackKeywords(keywords) {
                const quoted = keywords.map(keyword => `“${keyword}”`).join(', ');
                try {
                    const { added } = await this.changeContentFilterKeywords({ add: keywords });
                    this.showFeedbackToast({ kind: 'keywords', added, message: added.length ? `Content filters applied for ${quoted}.` : `Already in Content filters: ${quoted}.` });
                } catch (error) {
                    this.feedbackFailures.push({ message: `Could not apply filters for ${quoted}. ${error.message || ''}`.trim(),
                        retry: () => this.applySmartFeedbackKeywords(keywords) });
                }
            },
            retrySmartFeedback() {
                return this.feedbackFailures.shift()?.retry();
            },
            async undoSmartFeedback(toast = this.feedbackToast) {
                if (!toast || this.feedbackUndoBusy) return;
                this.feedbackUndoBusy = true;
                try {
                    if (toast.kind === 'story') {
                        if (this.hasArticleState('hiddenStates', toast.article)) await this.toggleState('hiddenStates', toast.article);
                    } else {
                        if (toast.added?.length) await this.changeContentFilterKeywords({ remove: toast.added });
                    }
                    if (this.feedbackToast === toast) this.dismissFeedbackToast();
                } catch (error) {
                    this.feedbackFailures.push({ message: `Could not undo. ${error.message || ''}`.trim(),
                        retry: () => this.undoSmartFeedback(toast) });
                } finally { this.feedbackUndoBusy = false; }
            },
            manageContentFilters() {
                this.dismissFeedbackToast();
                if (!this.contentFilterSettingsOpen) this.openContentFilterSettings();
            },
            isSmartFeedbackHidden(article, keywords = this.effectiveBlockedKeywordTokens()) {
                if (this.selectedFilterType === 'smart') {
                    if (this.hasArticleState('hiddenStates', article)) return true;
                    return ReaderSmartFeedback.storyHidden(article, keywords);
                }
                return ReaderSmartFeedback.matches(article, keywords);
            },
            trapFeedbackFocus(event) {
                const panel = event.currentTarget;
                if (event.key !== 'Tab') return;
                const nodes = [...panel.querySelectorAll('button:not([disabled]),input,textarea,a[href]')].filter(node => node.getClientRects().length);
                if (!nodes.length) return;
                if (event.shiftKey && document.activeElement === nodes[0]) { event.preventDefault(); nodes.at(-1).focus(); }
                else if (!event.shiftKey && document.activeElement === nodes.at(-1)) { event.preventDefault(); nodes[0].focus(); }
            },
        };
    }
};
