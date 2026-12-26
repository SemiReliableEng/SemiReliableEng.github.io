/**
 * Marginalia shelf rendering, universal search, responsive navigation, modal
 * history stack, and Ask AI export modal.
 *
 * Extracted from index.html (Option A modularization). Zero top-level browser
 * side effects so Node unit/linkage tests can import and invoke directly.
 */
import {
  esc,
  highlight,
  sanitizeStoredCoverUrl,
  getEntryAttribution,
} from './utils.mjs';

export const MODAL_IDS = ['modal-add', 'modal-meta', 'modal-edit-book', 'modal-ask-ai'];

export const AI_URLS = {
  claude: 'https://claude.ai',
  gemini: 'https://gemini.google.com',
};

export function createShelfUI({
  loadData,
  getCurrentBookId,
  setCurrentBookId,
  setCurrentTab = () => {},
  clearEditingEntry = () => {},
  renderBookDetail = () => {},
  openAddModal = () => {},
  searchBooks = () => {},
  resetSearchScreen = () => {},
  resetManualForm = () => {},
  updateSettingsFields = () => {},
  showToast = () => {},
} = {}) {
  let _closingViaPopstate = false;
  let shelfFilterHasHistory = false;

  function isDesktop() {
    return window.matchMedia('(min-width: 1024px)').matches;
  }

  function isClosingViaPopstate() {
    return _closingViaPopstate;
  }

  function openModalWithHistory(id) {
    history.pushState({ modal: id }, '');
    document.getElementById(id).classList.add('open');
  }

  function closeModalDirect(id) {
    if (id === 'modal-add') {
      if (typeof window.stopRecording === 'function') window.stopRecording();
    }
    document.getElementById(id).classList.remove('open');
  }

  function showScreen(id) {
    const desktop = isDesktop();
    const placeholder = document.getElementById('detail-placeholder');
    // Reset filter history tracking when navigating away
    shelfFilterHasHistory = false;

    if (desktop) {
      // Desktop: shelf always visible, detail screens in right panel
      const detailScreens = document.querySelectorAll('#panel-detail > .screen');

      if (id === 'screen-shelf') {
        detailScreens.forEach((s) => s.classList.remove('active'));
        placeholder.classList.add('active');
        document.getElementById('screen-shelf').classList.add('active');
        setCurrentBookId(null);
        renderShelf();
        history.replaceState({ screen: 'screen-shelf' }, '');
      } else {
        detailScreens.forEach((s) => s.classList.remove('active'));
        placeholder.classList.remove('active');
        document.getElementById(id).classList.add('active');
        document.getElementById('screen-shelf').classList.add('active');
        history.pushState({ screen: id }, '');
      }
    } else {
      // Mobile: single-screen navigation
      document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'));
      document.getElementById(id).classList.add('active');
      if (id === 'screen-shelf') {
        renderShelf();
        setCurrentBookId(null);
        history.replaceState({ screen: 'screen-shelf' }, '');
      } else {
        history.pushState({ screen: id }, '');
      }
    }

    if (id !== 'screen-search') resetManualForm();
    if (id === 'screen-search') resetSearchScreen();
    if (id === 'screen-settings') updateSettingsFields();
  }

  function onShelfFilterInput() {
    const q = document.getElementById('shelf-search-input').value.trim();
    if (q && !shelfFilterHasHistory) {
      // Push a state so back gesture can clear the filter
      history.pushState({ screen: 'screen-shelf', filtering: true }, '');
      shelfFilterHasHistory = true;
    } else if (!q && shelfFilterHasHistory) {
      shelfFilterHasHistory = false;
    }
    renderShelf();
  }

  function clearShelfFilter() {
    const inp = document.getElementById('shelf-search-input');
    if (inp.value.trim()) {
      inp.value = '';
      shelfFilterHasHistory = false;
      renderShelf();
    }
  }

  function openSearchWithQuery(q) {
    showScreen('screen-search');
    const inp = document.getElementById('search-input');
    inp.value = q;
    searchBooks(q);
  }

  function addBookFromShelf() {
    const q = (document.getElementById('shelf-search-input').value || '').trim();
    if (q) {
      openSearchWithQuery(q);
    } else {
      showScreen('screen-search');
    }
  }

  function openBook(bookId) {
    setCurrentBookId(bookId);
    setCurrentTab('quotes');
    renderBookDetail();
    showScreen('screen-book');
    // Update selection highlight on desktop
    if (isDesktop()) renderShelf();
  }

  function quickAddQuote(bookId) {
    setCurrentBookId(bookId);
    openAddModal();
  }

  function bookCardHTML(book, q, db = loadData()) {
    const count = db.entries.filter((e) => e.bookId === book.id && e.type === 'quote').length;
    const isQuoteBook = book.kind === 'quote_book';
    const safeCover = !isQuoteBook ? sanitizeStoredCoverUrl(book.cover) : '';
    const coverHtml = safeCover
      ? `<img class="book-cover" src="${esc(safeCover)}" alt="" loading="lazy">`
      : '';
    const placeholderStyle = safeCover ? 'display:none' : '';
    const placeholderIcon = isQuoteBook ? '📓' : '📗';
    const placeholderCls = isQuoteBook ? ' quote-book-cover' : '';
    const selectedCls = (isDesktop() && getCurrentBookId() === book.id) ? ' selected' : '';
    const authorSubtitle = isQuoteBook ? '<span class="quote-book-tag">Quote Collection</span>' : highlight(book.author, q);
    return `<div class="book-card${selectedCls}" data-book-id="${esc(book.id)}">
    <div class="book-cover-wrap">
      ${coverHtml}
      <div class="book-cover-placeholder${placeholderCls}" style="${placeholderStyle}">${placeholderIcon}</div>
    </div>
    <div class="book-info">
      <div>
        <div class="book-title">${highlight(book.title, q)}</div>
        <div class="book-author">${authorSubtitle}</div>
      </div>
      <div class="book-meta">
        <span class="quote-count">${count} quote${count !== 1 ? 's' : ''}</span>
      </div>
    </div>
    <button class="btn-add-quick" data-action="quick-add" data-book-id="${esc(book.id)}" title="Add quote">+</button>
  </div>`;
  }

  // The shelf doubles as a universal search: with no query it's the book shelf;
  // with a query it renders grouped Books / Quotes / Notes matches in place.
  function renderShelf() {
    const db = loadData();
    const el = document.getElementById('shelf-list');
    const filterEl = document.getElementById('shelf-search-input');
    const raw = filterEl ? filterEl.value.trim() : '';
    const q = raw.toLowerCase();

    // Sort books by most recent entry added.
    const latestEntry = Object.create(null);
    db.entries.forEach((e) => {
      if (!latestEntry[e.bookId] || e.createdAt > latestEntry[e.bookId]) latestEntry[e.bookId] = e.createdAt;
    });
    const books = [...db.books].sort((a, b) => (latestEntry[b.id] || b.addedAt || 0) - (latestEntry[a.id] || a.addedAt || 0));

    if (!q) {
      if (!books.length) {
        el.innerHTML = `<div class="shelf-empty">
        <div class="shelf-empty-icon">📖</div>
        <h3>Your shelf is empty</h3>
        <p>Tap <strong>+</strong> to search for a book and start logging quotes.</p>
      </div>`;
        return;
      }
      el.innerHTML = books.map((b) => bookCardHTML(b, '', db)).join('');
      return;
    }

    const matchBooks = books.filter((b) =>
      String(b.title || '').toLowerCase().includes(q) ||
      String(b.author || '').toLowerCase().includes(q) ||
      String(b.year || '').includes(q)
    );
    const byRecent = (a, b) => (b.createdAt || 0) - (a.createdAt || 0);
    const matchQuotes = db.entries
      .filter((e) => e.type === 'quote' && (
        String(e.text || '').toLowerCase().includes(q) ||
        String(e.author || '').toLowerCase().includes(q) ||
        String(e.source || '').toLowerCase().includes(q) ||
        String(e.url || '').toLowerCase().includes(q) ||
        String(e.location || '').toLowerCase().includes(q)
      ))
      .sort(byRecent);
    const matchNotes = db.entries
      .filter((e) => e.type === 'note' && String(e.text || '').toLowerCase().includes(q))
      .sort(byRecent);

    if (!matchBooks.length && !matchQuotes.length && !matchNotes.length) {
      const qe = esc(raw);
      el.innerHTML = `<div class="shelf-empty">
      <div class="shelf-empty-icon">🔍</div>
      <h3>Nothing matches &ldquo;${qe}&rdquo;</h3>
      <p>Not on your shelf yet?</p>
      <button class="btn-primary" data-action="search-shelf-query">Search for &ldquo;${qe}&rdquo;</button>
    </div>`;
      return;
    }

    const bookById = Object.create(null);
    db.books.forEach((b) => { bookById[b.id] = b; });
    const refHTML = (e) => {
      const b = bookById[e.bookId];
      if (!b) return '';
      const attr = getEntryAttribution(e, b);
      if (b.kind === 'quote_book') {
        const label = attr.primary ? highlight(attr.primary, q) : '';
        return label
          ? `<div class="quote-book-ref">— ${label} <span style="opacity:0.6">(${highlight(b.title, q)})</span></div>`
          : `<div class="quote-book-ref">— ${highlight(b.title, q)}</div>`;
      }
      return `<div class="quote-book-ref">— ${highlight(b.title, q)}${b.author ? ', ' + highlight(b.author, q) : ''}</div>`;
    };
    const resultHTML = (e, cls) => `<div class="search-result${cls}" data-book-id="${esc(e.bookId)}">
    <div class="search-result-text">${highlight(e.text, q)}</div>
    ${refHTML(e)}
  </div>`;

    let html = '';
    if (matchBooks.length) {
      html += `<div class="search-section-label">Books · ${matchBooks.length}</div>`;
      html += matchBooks.map((b) => bookCardHTML(b, q, db)).join('');
    }
    if (matchQuotes.length) {
      html += `<div class="search-section-label">Quotes · ${matchQuotes.length}</div>`;
      html += matchQuotes.map((e) => resultHTML(e, '')).join('');
    }
    if (matchNotes.length) {
      html += `<div class="search-section-label">Notes · ${matchNotes.length}</div>`;
      html += matchNotes.map((e) => resultHTML(e, ' search-result-note')).join('');
    }
    el.innerHTML = html;
  }

  function openAskAIModal() {
    const db = loadData();
    const quotes = db.entries.filter((e) => e.type === 'quote');
    if (!quotes.length) { showToast('No quotes to share yet.'); return; }
    openModalWithHistory('modal-ask-ai');
  }

  function askAI(destination) {
    history.back();

    const db = loadData();
    const quotes = db.entries.filter((e) => e.type === 'quote');
    const lines = quotes.map((e) => {
      const book = db.books.find((b) => b.id === e.bookId);
      const attr = getEntryAttribution(e, book);
      return `- "${e.text}" — ${attr.context}`;
    }).join('\n');

    const prompt = `Here are all my saved book quotes:\n\n${lines}\n\nI'd love to discuss these with you. What patterns, themes, or ideas do you notice across them? Feel free to ask me questions too.`;

    const url = AI_URLS[destination];
    navigator.clipboard.writeText(prompt).then(() => {
      showToast('Prompt copied — opening ' + (destination === 'claude' ? 'Claude' : 'Gemini'));
      setTimeout(() => window.open(url, '_blank', 'noopener,noreferrer'), 600);
    }).catch(() => {
      window.open(url, '_blank', 'noopener,noreferrer');
      showToast('Prompt could not be copied — paste manually');
    });
  }

  function handlePopstate() {
    // Check if a modal is open — close it first
    for (const id of MODAL_IDS) {
      const el = document.getElementById(id);
      if (el && el.classList.contains('open')) {
        _closingViaPopstate = true;
        closeModalDirect(id);
        if (id === 'modal-add') clearEditingEntry();
        _closingViaPopstate = false;
        return;
      }
    }

    // If filter is active, back clears it (both mobile and desktop)
    if (shelfFilterHasHistory) {
      clearShelfFilter();
      return;
    }

    if (isDesktop()) {
      const detailScreens = document.querySelectorAll('#panel-detail > .screen');
      const hasActive = Array.from(detailScreens).some((s) => s.classList.contains('active'));
      if (hasActive) {
        detailScreens.forEach((s) => s.classList.remove('active'));
        document.getElementById('detail-placeholder').classList.add('active');
        setCurrentBookId(null);
        renderShelf();
      }
    } else {
      const active = document.querySelector('.screen.active');
      if (active && active.id !== 'screen-shelf') {
        showScreen('screen-shelf');
      }
    }
  }

  function wireEvents() {
    document.getElementById('shelf-list')?.addEventListener('click', (e) => {
      const quickBtn = e.target.closest('[data-action="quick-add"]');
      if (quickBtn) {
        e.stopPropagation();
        const bookId = quickBtn.dataset.bookId;
        if (bookId) quickAddQuote(bookId);
        return;
      }
      const searchBtn = e.target.closest('[data-action="search-shelf-query"]');
      if (searchBtn) {
        openSearchWithQuery(document.getElementById('shelf-search-input').value.trim());
        return;
      }
      const bookTarget = e.target.closest('[data-book-id]');
      if (bookTarget) {
        const bookId = bookTarget.dataset.bookId;
        if (bookId) openBook(bookId);
      }
    });

    window.addEventListener('popstate', handlePopstate);

    // Handle crossing the desktop/mobile breakpoint
    const desktopMQ = window.matchMedia('(min-width: 1024px)');
    desktopMQ.addEventListener('change', (e) => {
      const placeholder = document.getElementById('detail-placeholder');
      if (e.matches) {
        document.getElementById('screen-shelf').classList.add('active');
        const hasDetail = document.querySelector('#panel-detail > .screen.active');
        if (!hasDetail) placeholder.classList.add('active');
      } else {
        placeholder.classList.remove('active');
        const activeDetail = document.querySelector('#panel-detail > .screen.active');
        if (activeDetail) {
          document.getElementById('screen-shelf').classList.remove('active');
        }
      }
    });

    renderShelf();
    history.replaceState({ screen: 'screen-shelf' }, '');
    if (isDesktop()) {
      document.getElementById('detail-placeholder')?.classList.add('active');
    }
  }

  return {
    isDesktop,
    isClosingViaPopstate,
    openModalWithHistory,
    closeModalDirect,
    showScreen,
    onShelfFilterInput,
    clearShelfFilter,
    openSearchWithQuery,
    addBookFromShelf,
    openBook,
    quickAddQuote,
    bookCardHTML,
    renderShelf,
    openAskAIModal,
    askAI,
    handlePopstate,
    wireEvents,
  };
}
