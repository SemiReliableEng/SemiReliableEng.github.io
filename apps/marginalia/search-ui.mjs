/**
 * Marginalia book search, metadata matching, manual book entry, and Quote
 * Collection creation UI module.
 *
 * Extracted from index.html (Option A modularization). Zero top-level browser
 * side effects so Node unit/linkage tests can import and invoke directly.
 */
import {
  esc,
  sanitizeHttpsCoverUrl,
  normaliseGoogle,
  normaliseOL,
  dedupeResults,
} from './utils.mjs';

/**
 * Fetch book results in parallel from Google Books & Open Library, normalize
 * cover URLs to HTTPS, and deduplicate by title + author.
 */
export async function fetchBookResults(query, limit = 10) {
  const q = encodeURIComponent(String(query || '').trim());
  const gbUrl = `https://www.googleapis.com/books/v1/volumes?q=${q}&maxResults=${limit}&fields=items(id,volumeInfo(title,authors,publishedDate,imageLinks))`;
  const olUrl = `https://openlibrary.org/search.json?q=${q}&limit=${limit}&fields=key,title,author_name,first_publish_year,cover_i,cover_edition_key`;

  const [gbResult, olResult] = await Promise.allSettled([
    fetch(gbUrl).then((r) => r.json()).catch(() => null),
    fetch(olUrl).then((r) => r.json()).catch(() => null),
  ]);

  const gbItems = (gbResult.status === 'fulfilled' && gbResult.value?.items)
    ? gbResult.value.items.map(normaliseGoogle)
    : [];
  const olItems = (olResult.status === 'fulfilled' && olResult.value?.docs)
    ? olResult.value.docs.map(normaliseOL)
    : [];

  return dedupeResults([...gbItems, ...olItems]).filter((i) => i.title);
}

export function manualEntryFooter() {
  return `<div class="manual-add-bar" data-action="show-manual-form">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="16"/><line x1="8" y1="12" x2="16" y2="12"/>
    </svg>
    Can't find it? Add manually
  </div>`;
}

export function createSearchUI({
  loadData,
  getCurrentBookId,
  applyOp,
  setLastAccessed,
  showToast = () => {},
  openBook = () => {},
  renderBookDetail = () => {},
  openModalWithHistory = () => {},
  fetchBookResultsImpl = fetchBookResults,
} = {}) {
  let _metaCandidates = [];
  let _searchResultItems = [];
  let searchTimer = null;
  let manualFormActive = false;

  function resetManualForm() {
    manualFormActive = false;
  }

  function resetSearchScreen() {
    manualFormActive = false;
    const tabs = document.querySelector('.search-mode-tabs');
    if (tabs) tabs.style.display = 'flex';
    switchSearchMode('book');
    const inp = document.getElementById('search-input');
    if (inp) {
      inp.value = '';
      setTimeout(() => inp.focus(), 50);
    }
    const results = document.getElementById('search-results');
    if (results) {
      results.innerHTML = `<div class="search-hint"><div class="search-hint-icon">📚</div>Search for a book to add it to your shelf</div>`;
    }
  }

  async function findMetadata() {
    const db = loadData();
    const currentBookId = getCurrentBookId();
    const book = db.books.find((b) => b.id === currentBookId);
    if (!book) return;

    const body = document.getElementById('modal-meta-body');
    _metaCandidates = [];
    body.innerHTML = `<div class="spinner"><span class="spin">⟳</span> Searching for "${esc(book.title)}"…</div>`;
    openModalWithHistory('modal-meta');

    const q = [book.title, book.author].filter(Boolean).join(' ');
    const merged = await fetchBookResultsImpl(q, 8);

    if (!merged.length) {
      body.innerHTML = `<div class="search-hint">No matches found. Try editing the book title and searching again.</div>`;
      return;
    }

    _metaCandidates = merged.map((item) => ({
      googleId: item.id,
      title: item.title,
      author: item.author,
      year: item.year,
      cover: sanitizeHttpsCoverUrl(item.cover),
      source: item.source,
    }));

    body.innerHTML = `<div style="font-size:13px;color:var(--muted);margin-bottom:12px">Select the correct edition to import its cover and metadata:</div>` +
      _metaCandidates.map((item, i) => {
        const coverHtml = item.cover
          ? `<img class="meta-candidate-cover" src="${esc(item.cover)}" alt=""><div class="meta-candidate-placeholder" style="display:none">📗</div>`
          : `<div class="meta-candidate-placeholder">📗</div>`;
        return `<div class="meta-candidate" data-action="import-meta" data-idx="${i}">
          ${coverHtml}
          <div class="meta-candidate-info">
            <div class="meta-candidate-title">${esc(item.title)}</div>
            ${item.author ? `<div class="meta-candidate-author">${esc(item.author)}</div>` : ''}
            ${item.year ? `<div class="meta-candidate-year">${esc(item.year)}</div>` : ''}
            <div style="font-size:11px;color:var(--warm-mid);margin-top:2px">${esc(item.source)}</div>
          </div>
          <div class="meta-check">›</div>
        </div>`;
      }).join('');
  }

  function importMetadata(payload) {
    if (!payload || typeof payload !== 'object') return;
    const db = loadData();
    const currentBookId = getCurrentBookId();
    const book = db.books.find((b) => b.id === currentBookId);
    if (!book) return;
    const updates = { googleId: payload.googleId, cover: sanitizeHttpsCoverUrl(payload.cover) };
    if (payload.author) updates.author = payload.author;
    if (payload.year) updates.year = payload.year;
    applyOp('update-book', currentBookId, updates);
    loadData();
    history.back();
    showToast('Metadata imported!');
    renderBookDetail();
  }

  async function searchBooks(q) {
    const el = document.getElementById('search-results');
    _searchResultItems = [];
    el.innerHTML = `<div class="spinner"><span class="spin">⟳</span> Searching…</div>`;

    const merged = await fetchBookResultsImpl(q, 12);

    if (!merged.length) {
      el.innerHTML = `<div class="search-hint"><div class="search-hint-icon">🔍</div>No books found. Try a different search.</div>` + manualEntryFooter();
      return;
    }
    renderSearchResults(merged);
  }

  function showManualForm() {
    manualFormActive = true;
    const q = document.getElementById('search-input').value.trim();
    // Swap panels — search input is now hidden, no focus stealing
    document.getElementById('search-panel').style.display = 'none';
    document.querySelector('.search-mode-tabs').style.display = 'none';
    const panel = document.getElementById('manual-panel');
    panel.style.display = 'block';
    // Pre-fill title from search query
    document.getElementById('manual-title').value = q;
    document.getElementById('manual-author').value = '';
    document.getElementById('manual-year').value = '';
    setTimeout(() => document.getElementById('manual-title').focus(), 100);
  }

  function hideManualPanel() {
    manualFormActive = false;
    document.getElementById('manual-panel').style.display = 'none';
    document.getElementById('collection-panel').style.display = 'none';
    document.getElementById('search-panel').style.display = 'flex';
    document.querySelector('.search-mode-tabs').style.display = 'flex';
    // Re-run last search if there was one
    const q = document.getElementById('search-input').value.trim();
    if (q) searchBooks(q);
    setTimeout(() => document.getElementById('search-input').focus(), 50);
  }

  function switchSearchMode(mode) {
    const isBook = mode === 'book';
    document.getElementById('btn-mode-book').classList.toggle('active', isBook);
    document.getElementById('btn-mode-collection').classList.toggle('active', !isBook);
    document.getElementById('search-screen-title').textContent = isBook ? 'Add a Book' : 'New Quote Collection';
    document.getElementById('manual-panel').style.display = 'none';

    if (isBook) {
      document.getElementById('collection-panel').style.display = 'none';
      document.getElementById('search-panel').style.display = 'flex';
      const inp = document.getElementById('search-input');
      setTimeout(() => inp.focus(), 50);
    } else {
      document.getElementById('search-panel').style.display = 'none';
      document.getElementById('collection-panel').style.display = 'block';
      const inp = document.getElementById('collection-title');
      setTimeout(() => inp.focus(), 50);
    }
  }

  function addQuoteBook() {
    const title = (document.getElementById('collection-title').value || '').trim();
    if (!title) { showToast('Please enter a collection title'); return; }
    const bookId = 'b_' + Date.now();
    applyOp('add-book', bookId, {
      kind: 'quote_book',
      title,
      author: '',
      year: '',
      cover: '',
      addedAt: Date.now(),
    });
    setLastAccessed(bookId);
    loadData();
    document.getElementById('collection-title').value = '';
    showToast('Collection created!');
    openBook(bookId);
  }

  function addBookManually() {
    const title = (document.getElementById('manual-title').value || '').trim();
    if (!title) { showToast('Please enter a title'); return; }
    const author = (document.getElementById('manual-author').value || '').trim();
    let year = (document.getElementById('manual-year').value || '').trim();
    year = year.replace(/[^\d-]/g, '').slice(0, 10);
    const bookId = 'b_' + Date.now();
    applyOp('add-book', bookId, {
      googleId: null,
      title,
      author: author || '',
      year: year || '',
      cover: '',
      addedAt: Date.now(),
    });
    setLastAccessed(bookId);
    loadData();
    showToast('Added to shelf!');
    openBook(bookId);
  }

  function renderSearchResults(items) {
    const el = document.getElementById('search-results');
    _searchResultItems = items.map((item) => ({
      id: item.id,
      title: item.title,
      author: item.author,
      year: item.year,
      cover: sanitizeHttpsCoverUrl(item.cover),
      source: item.source,
    }));
    el.innerHTML = _searchResultItems.map((item, i) => {
      const coverHtml = item.cover
        ? `<img class="result-cover" src="${esc(item.cover)}" alt="" loading="lazy"><div class="result-cover-placeholder" style="display:none">📗</div>`
        : `<div class="result-cover-placeholder">📗</div>`;
      return `<div class="search-result-item" data-action="add-search-book" data-idx="${i}">
        ${coverHtml}
        <div class="result-info">
          <div class="result-title">${esc(item.title)}</div>
          <div class="result-author">${esc(item.author)}</div>
          ${item.year ? `<div class="result-year">${esc(item.year)}</div>` : ''}
          <div style="font-size:11px;color:var(--warm-mid);margin-top:2px">${esc(item.source)}</div>
        </div>
      </div>`;
    }).join('') + manualEntryFooter();
  }

  function addBookFromSearch(bookData) {
    if (!bookData || typeof bookData !== 'object') return;
    const db = loadData();
    // Check if already exists
    const existing = db.books.find((b) => b.googleId === bookData.id);
    if (existing) {
      showToast('Already on your shelf!');
      openBook(existing.id);
      return;
    }
    const bookId = 'b_' + Date.now();
    applyOp('add-book', bookId, {
      googleId: bookData.id,
      title: bookData.title,
      author: bookData.author,
      year: bookData.year,
      cover: sanitizeHttpsCoverUrl(bookData.cover),
      addedAt: Date.now(),
    });
    setLastAccessed(bookId);
    loadData();
    document.getElementById('search-input').value = '';
    showToast('Added to shelf!');
    openBook(bookId);
  }

  function wireEvents() {
    document.getElementById('search-input')?.addEventListener('input', function () {
      if (manualFormActive) return;
      clearTimeout(searchTimer);
      const q = this.value.trim();
      if (!q) {
        _searchResultItems = [];
        document.getElementById('search-results').innerHTML = `<div class="search-hint"><div class="search-hint-icon">📚</div>Search for a book to add it to your shelf</div>`;
        return;
      }
      document.getElementById('search-results').innerHTML = `<div class="spinner"><span class="spin">⟳</span> Searching…</div>`;
      searchTimer = setTimeout(() => searchBooks(q), 400);
    });

    document.getElementById('screen-search')?.addEventListener('transitionend', () => {
      if (document.getElementById('screen-search').classList.contains('active')) {
        document.getElementById('search-input').focus();
      }
    });

    document.getElementById('modal-meta-body')?.addEventListener('click', (e) => {
      const itemEl = e.target.closest('[data-action="import-meta"]');
      if (!itemEl) return;
      const idx = Number(itemEl.dataset.idx);
      if (Number.isInteger(idx) && idx >= 0 && idx < _metaCandidates.length) {
        importMetadata(_metaCandidates[idx]);
      }
    });

    document.getElementById('search-results')?.addEventListener('click', (e) => {
      const manualEl = e.target.closest('[data-action="show-manual-form"]');
      if (manualEl) {
        showManualForm();
        return;
      }
      const itemEl = e.target.closest('[data-action="add-search-book"]');
      if (!itemEl) return;
      const idx = Number(itemEl.dataset.idx);
      if (Number.isInteger(idx) && idx >= 0 && idx < _searchResultItems.length) {
        addBookFromSearch(_searchResultItems[idx]);
      }
    });

    document.getElementById('modal-meta')?.addEventListener('click', function (e) {
      if (e.target === this) history.back();
    });
  }

  return {
    resetManualForm,
    resetSearchScreen,
    findMetadata,
    importMetadata,
    searchBooks,
    renderSearchResults,
    showManualForm,
    hideManualPanel,
    switchSearchMode,
    addQuoteBook,
    addBookManually,
    addBookFromSearch,
    wireEvents,
  };
}
