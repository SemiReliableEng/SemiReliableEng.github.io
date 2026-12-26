/**
 * Marginalia book detail view, book metadata edit modal, quote/note tabs &
 * rendering, copy/delete entry actions, cover upload, and add/edit entry modal.
 *
 * Extracted from index.html (Option A modularization). Zero top-level browser
 * side effects so Node unit/linkage tests can import and invoke directly.
 */
import {
  esc,
  formatDate,
  formatDateInput,
  formatUrlDomain,
  sanitizeQuoteUrl,
  sanitizeStoredCoverUrl,
  getEntryAttribution,
} from './utils.mjs';

export function createBookDetailUI({
  loadData,
  getCurrentBookId,
  setCurrentBookId,
  applyOp,
  applyOps,
  setLastAccessed,
  showToast = () => {},
  showScreen = () => {},
  renderShelf = () => {},
  openModalWithHistory = () => {},
  closeModalDirect = () => {},
  isClosingViaPopstate = () => false,
  updateOCRVisibility = () => {},
  findMetadata = () => {},
  downscaleImage,
} = {}) {
  let currentTab = 'quotes';
  let entryType = 'quote';
  let editingEntryId = null;

  function getEntryType() {
    return entryType;
  }

  function setCurrentTab(tab) {
    currentTab = tab;
  }

  function clearEditingEntry() {
    editingEntryId = null;
  }

  function renderBookDetail() {
    const db = loadData();
    const currentBookId = getCurrentBookId();
    const book = db.books.find((b) => b.id === currentBookId);
    if (!book) return;

    const isQuoteBook = book.kind === 'quote_book';

    if (isQuoteBook) {
      const count = db.entries.filter((e) => e.bookId === book.id && e.type === 'quote').length;
      document.getElementById('book-hero').innerHTML = `
      <div class="book-hero-cover-placeholder quote-book-cover" style="cursor:default">📓</div>
      <div class="book-hero-info">
        <div class="book-hero-title" style="cursor:default">${esc(book.title)}</div>
        <div class="book-hero-author" style="cursor:default;color:var(--md-primary);font-weight:500">Quote Collection</div>
        <div class="book-hero-year">${count} quote${count !== 1 ? 's' : ''}</div>
        <div class="book-hero-actions">
          <button class="meta-btn" data-action="edit-book">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
              <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
            </svg>
            Edit title
          </button>
        </div>
      </div>`;
      document.getElementById('modal-book-title').textContent = book.title || '';
      renderBookContent();
      return;
    }

    const safeCover = sanitizeStoredCoverUrl(book.cover);
    const coverHtml = safeCover
      ? `<img class="book-hero-cover" src="${esc(safeCover)}" alt=""><div class="book-hero-cover-placeholder" style="display:none">📗</div>`
      : `<div class="book-hero-cover-placeholder" data-action="pick-cover" title="Tap to set cover image">📗</div>`;
    const startedLabel = book.startedAt ? formatDate(book.startedAt) : '';
    document.getElementById('book-hero').innerHTML = `
    ${coverHtml}
    <div class="book-hero-info">
      <a class="book-hero-title" href="https://www.google.com/search?q=${encodeURIComponent((book.title || '') + ' book')}" target="_blank" rel="noopener noreferrer">${esc(book.title)}</a>
      <a class="book-hero-author" href="https://www.google.com/search?q=${encodeURIComponent(book.author || '')}" target="_blank" rel="noopener noreferrer">${esc(book.author)}</a>
      ${book.year ? `<div class="book-hero-year">${esc(book.year)}</div>` : ''}
      ${startedLabel ? `<div class="book-hero-year">Started ${esc(startedLabel)}</div>` : ''}
      <div class="book-hero-actions">
        <button class="meta-btn" data-action="edit-book">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
            <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
          </svg>
          Edit
        </button>
        <button class="meta-btn" data-action="find-metadata">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>
          </svg>
          Find metadata
        </button>
      </div>
    </div>`;

    document.getElementById('modal-book-title').textContent = book.title || '';
    renderBookContent();
  }

  function openBookEdit() {
    const db = loadData();
    const currentBookId = getCurrentBookId();
    const book = db.books.find((b) => b.id === currentBookId);
    if (!book) return;
    const isQuoteBook = book.kind === 'quote_book';

    document.getElementById('edit-book-title').value = book.title || '';
    document.getElementById('edit-book-author').value = book.author || '';
    document.getElementById('edit-book-year').value = book.year || '';
    document.getElementById('edit-book-started').value = formatDateInput(book.startedAt);

    document.getElementById('edit-author-group').style.display = isQuoteBook ? 'none' : '';
    document.getElementById('edit-year-group').style.display = isQuoteBook ? 'none' : '';
    document.getElementById('edit-started-group').style.display = isQuoteBook ? 'none' : '';
    document.getElementById('modal-edit-book-title').textContent = isQuoteBook ? 'Edit Collection' : 'Edit Book';

    openModalWithHistory('modal-edit-book');
  }

  function saveBookEdit() {
    const db = loadData();
    const currentBookId = getCurrentBookId();
    const book = db.books.find((b) => b.id === currentBookId);
    if (!book) return;
    const isQuoteBook = book.kind === 'quote_book';

    const patch = {
      title: document.getElementById('edit-book-title').value.trim() || book.title,
    };
    if (!isQuoteBook) {
      const startedVal = document.getElementById('edit-book-started').value;
      patch.author = document.getElementById('edit-book-author').value.trim();
      patch.year = document.getElementById('edit-book-year').value.trim().replace(/[^\d-]/g, '').slice(0, 10);
      patch.startedAt = startedVal ? new Date(startedVal + 'T00:00:00').getTime() : '';
    }
    applyOp('update-book', currentBookId, patch);
    loadData();
    history.back();
    renderBookDetail();
    renderShelf();
    showToast(isQuoteBook ? 'Collection updated!' : 'Book updated!');
  }

  function switchTab(tab) {
    currentTab = tab;
    document.getElementById('tab-quotes')?.classList.toggle('active', tab === 'quotes');
    document.getElementById('tab-notes')?.classList.toggle('active', tab === 'notes');
    renderBookContent();
  }

  function renderBookContent() {
    const db = loadData();
    const currentBookId = getCurrentBookId();
    const type = currentTab === 'quotes' ? 'quote' : 'note';
    const entries = db.entries.filter((e) => e.bookId === currentBookId && e.type === type);
    const el = document.getElementById('book-content');

    if (!entries.length) {
      el.innerHTML = `<div class="quotes-empty">
      <div class="quotes-empty-icon">${type === 'quote' ? '💬' : '📝'}</div>
      No ${currentTab} yet. Tap <strong>+</strong> to add one.
    </div>`;
      return;
    }

    const sorted = [...entries].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

    if (type === 'quote') {
      el.innerHTML = `<div class="section-label">${entries.length} quote${entries.length !== 1 ? 's' : ''}</div>` +
        sorted.map((e) => {
          let metaHtml = '';
          const attr = getEntryAttribution(e, db.books.find((b) => b.id === currentBookId));
          if (attr.authorSource) {
            metaHtml += `<div class="quote-attribution">— ${esc(attr.authorSource)}</div>`;
          } else if (attr.location) {
            metaHtml += `<div class="quote-location">📍 ${esc(attr.location)}</div>`;
          }
          if (attr.url) {
            const safeUrl = sanitizeQuoteUrl(attr.url);
            if (safeUrl) {
              const domain = formatUrlDomain(safeUrl);
              metaHtml += `<div class="quote-link"><a href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">🔗 ${esc(domain)}</a></div>`;
            }
          }
          const eid = esc(e.id);
          return `
        <div class="quote-card" data-action="edit-entry" data-id="${eid}">
          <button class="quote-delete" data-action="delete-entry" data-id="${eid}" title="Delete">✕</button>
          <div class="quote-text">${esc(e.text)}</div>
          ${metaHtml}
          ${e.userAdded ? `<div class="quote-date">${esc(formatDate(e.createdAt))}</div>` : ''}
          <button class="quote-copy" data-action="copy-quote" data-id="${eid}" title="Copy quote"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg></button>
        </div>`;
        }).join('');
    } else {
      el.innerHTML = `<div class="section-label">${entries.length} note${entries.length !== 1 ? 's' : ''}</div>` +
        sorted.map((e) => {
          const eid = esc(e.id);
          return `
        <div class="note-card" data-action="edit-entry" data-id="${eid}">
          <button class="note-delete" data-action="delete-entry" data-id="${eid}" title="Delete">✕</button>
          <div class="note-text">${esc(e.text)}</div>
          ${e.userAdded ? `<div class="note-date">${esc(formatDate(e.createdAt))}</div>` : ''}
        </div>`;
        }).join('');
    }
  }

  function deleteCurrentBook() {
    const db = loadData();
    const currentBookId = getCurrentBookId();
    const book = db.books.find((b) => b.id === currentBookId);
    if (!book) return;
    if (!confirm(`Remove "${book.title}" and all its quotes from your shelf?`)) return;
    const entriesToDelete = db.entries.filter((e) => e.bookId === currentBookId);
    const ops = entriesToDelete.map((e) => ({ opType: 'delete-entry', entityId: e.id, data: {} }));
    ops.push({ opType: 'delete-book', entityId: currentBookId, data: {} });
    applyOps(ops);
    loadData();
    showScreen('screen-shelf');
  }

  function copyQuote(id) {
    const db = loadData();
    const entry = db.entries.find((e) => e.id === id);
    if (!entry) return;
    const book = db.books.find((b) => b.id === entry.bookId);
    const attr = getEntryAttribution(entry, book);

    let source = '';
    if (attr.isQuoteBook) {
      if (attr.authorSource) {
        source = `\n— ${attr.authorSource}${attr.url ? ` (${attr.url})` : ''}`;
      } else if (attr.location) {
        source = `\n— ${attr.location}`;
      }
    } else if (book) {
      source = `\n— ${attr.primary}`;
    }

    navigator.clipboard.writeText(`"${entry.text}"${source}`)
      .then(() => showToast('Copied!'))
      .catch(() => showToast('Could not copy'));
  }

  function deleteEntry(id) {
    const db = loadData();
    const entry = db.entries.find((e) => e.id === id);
    if (!entry) return;
    const label = entry.type === 'quote' ? 'quote' : 'note';
    const text = String(entry.text || '');
    const preview = text.length > 60 ? text.substring(0, 60) + '…' : text;
    if (!confirm(`Delete this ${label}?\n\n"${preview}"`)) return;
    applyOp('delete-entry', id, {});
    const updatedDb = loadData();
    renderBookContent();
    renderShelf();
    const book = updatedDb.books.find((b) => b.id === entry.bookId);
    if (book && book.kind === 'quote_book') renderBookDetail();
  }

  function populateLocationSuggestions() {
    const container = document.getElementById('location-suggestions');
    const currentBookId = getCurrentBookId();
    if (!currentBookId) { container.innerHTML = ''; return; }
    const db = loadData();
    const seen = new Set();
    const locations = [];
    db.entries
      .filter((e) => e.bookId === currentBookId && e.type === 'quote' && e.location)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .forEach((e) => {
        if (!seen.has(e.location)) {
          seen.add(e.location);
          locations.push(e.location);
        }
      });
    if (!locations.length) { container.innerHTML = ''; return; }
    container.innerHTML = `<div class="location-suggestions-list">
    <div class="location-suggestions-label">Previous locations</div>
    ${locations.map((loc) =>
      `<button class="location-suggestion" type="button">${esc(loc)}</button>`
    ).join('')}
  </div>`;
  }

  function setType(type) {
    entryType = type;
    document.getElementById('type-quote').classList.toggle('active', type === 'quote');
    document.getElementById('type-note').classList.toggle('active', type === 'note');
    document.getElementById('text-label').textContent = type === 'quote' ? 'Quote text' : 'Your note';
    document.getElementById('entry-text').placeholder = type === 'quote' ? 'Paste or type the quote…' : 'Write your thought…';

    const db = loadData();
    const currentBookId = getCurrentBookId();
    const book = currentBookId ? db.books.find((b) => b.id === currentBookId) : null;
    const isQuoteBook = book?.kind === 'quote_book';

    if (isQuoteBook) {
      document.getElementById('location-group').style.display = 'none';
      document.getElementById('quote-book-fields').style.display = type === 'quote' ? 'block' : 'none';
    } else {
      document.getElementById('quote-book-fields').style.display = 'none';
      document.getElementById('location-group').style.display = type === 'quote' ? '' : 'none';
    }

    if (!editingEntryId) document.getElementById('btn-save').textContent = type === 'quote' ? 'Save Quote' : 'Save Note';
    updateOCRVisibility();
  }

  function openAddModal() {
    editingEntryId = null;
    entryType = 'quote';
    const db = loadData();
    const currentBookId = getCurrentBookId();
    const book = currentBookId ? db.books.find((b) => b.id === currentBookId) : null;
    const isQuoteBook = book?.kind === 'quote_book';

    setType('quote');
    document.getElementById('entry-text').value = '';
    document.getElementById('entry-location').value = '';
    document.getElementById('entry-author').value = '';
    document.getElementById('entry-source').value = '';
    document.getElementById('entry-url').value = '';
    document.getElementById('move-group').style.display = 'none';
    document.getElementById('btn-save').textContent = 'Save Quote';

    openModalWithHistory('modal-add');
    const toggle = document.querySelector('.type-toggle');
    if (toggle) toggle.style.display = '';
    updateOCRVisibility();
    if (!isQuoteBook) populateLocationSuggestions();
    setTimeout(() => document.getElementById('entry-text')?.focus(), 200);

    if (book) {
      const title = String(book.title || '');
      document.getElementById('modal-book-title').textContent = title.length > 28 ? title.substring(0, 28) + '…' : title;
    }
  }

  function openEditModal(id) {
    const db = loadData();
    const entry = db.entries.find((e) => e.id === id);
    if (!entry) return;

    editingEntryId = id;
    setCurrentBookId(entry.bookId);
    entryType = entry.type;

    const currentBookId = entry.bookId;
    const book = db.books.find((b) => b.id === currentBookId);
    const isQuoteBook = book?.kind === 'quote_book';

    setType(entry.type);

    document.getElementById('entry-text').value = entry.text || '';
    document.getElementById('entry-location').value = entry.location || '';
    document.getElementById('entry-author').value = entry.author || '';
    document.getElementById('entry-source').value = entry.source || '';
    document.getElementById('entry-url').value = entry.url || '';

    // Setup move-group if editing in a quote book
    const moveGroup = document.getElementById('move-group');
    const bookSelect = document.getElementById('entry-book-id');
    if (isQuoteBook) {
      const quoteBooks = db.books.filter((b) => b.kind === 'quote_book');
      if (quoteBooks.length > 1) {
        bookSelect.innerHTML = quoteBooks.map((b) =>
          `<option value="${esc(b.id)}" ${b.id === currentBookId ? 'selected' : ''}>${esc(b.title)}</option>`
        ).join('');
        moveGroup.style.display = 'block';
      } else {
        moveGroup.style.display = 'none';
      }
    } else {
      moveGroup.style.display = 'none';
    }

    const toggle = document.querySelector('.type-toggle');
    if (toggle) toggle.style.display = 'none';
    document.getElementById('modal-book-title').textContent = 'Edit ' + (entry.type === 'quote' ? 'Quote' : 'Note');
    document.getElementById('btn-save').textContent = 'Save Changes';
    openModalWithHistory('modal-add');
    updateOCRVisibility();
    if (!isQuoteBook) populateLocationSuggestions();
    setTimeout(() => document.getElementById('entry-text')?.focus(), 200);
  }

  function closeModal() {
    if (typeof window.stopRecording === 'function') window.stopRecording();
    if (isClosingViaPopstate()) {
      closeModalDirect('modal-add');
    } else {
      history.back();
    }
    editingEntryId = null;
  }

  function saveEntry() {
    const text = document.getElementById('entry-text').value.trim();
    if (!text) { showToast('Please enter some text'); return; }

    const db = loadData();
    const currentBookId = getCurrentBookId();
    if (!currentBookId) { showToast('No book selected'); return; }

    const book = db.books.find((b) => b.id === currentBookId);
    const isQuoteBook = book?.kind === 'quote_book';

    let author = '';
    let source = '';
    let url = '';
    let location = '';

    if (entryType === 'quote') {
      if (isQuoteBook) {
        author = document.getElementById('entry-author').value.trim();
        source = document.getElementById('entry-source').value.trim();
        url = document.getElementById('entry-url').value.trim();
        if (editingEntryId) {
          const existing = db.entries.find((e) => e.id === editingEntryId);
          location = existing?.location || '';
        }
      } else {
        location = document.getElementById('entry-location').value.trim();
      }
    }

    if (editingEntryId) {
      const entry = db.entries.find((e) => e.id === editingEntryId);
      if (!entry) { showToast('Entry not found'); return; }

      let targetBookId = currentBookId;
      const moveGroup = document.getElementById('move-group');
      if (isQuoteBook && moveGroup && moveGroup.style.display !== 'none') {
        const select = document.getElementById('entry-book-id');
        if (select && select.value) targetBookId = select.value;
      }

      const patch = {
        text,
        bookId: targetBookId,
      };
      if (entryType === 'quote') {
        if (isQuoteBook) {
          patch.author = author;
          patch.source = source;
          patch.url = url;
        } else {
          patch.location = location;
        }
      }
      applyOp('update-entry', editingEntryId, patch);
      if (targetBookId !== currentBookId) {
        setCurrentBookId(targetBookId);
      }
      loadData();
      closeModal();
      showToast('Changes saved!');
    } else {
      const entryId = 'e_' + Date.now();
      const now = Date.now();
      const data = {
        bookId: currentBookId,
        type: entryType,
        text,
        createdAt: now,
        userAdded: true,
      };
      if (entryType === 'quote') {
        if (isQuoteBook) {
          data.author = author;
          data.source = source;
          data.url = url;
          data.location = '';
        } else {
          data.location = location;
        }
      }
      applyOp('add-entry', entryId, data);
      setLastAccessed(currentBookId);
      if (book && !book.startedAt && !isQuoteBook) {
        applyOp('update-book', currentBookId, { startedAt: now });
      }
      loadData();
      closeModal();
      showToast(`${entryType === 'quote' ? 'Quote' : 'Note'} saved!`);
    }

    renderShelf();
    if (document.getElementById('screen-book')?.classList.contains('active')) {
      switchTab(entryType === 'quote' ? 'quotes' : 'notes');
      renderBookDetail();
    }
  }

  function wireEvents() {
    document.getElementById('book-hero')?.addEventListener('click', (e) => {
      const actionEl = e.target.closest('[data-action]');
      if (!actionEl) return;
      const action = actionEl.dataset.action;
      if (action === 'pick-cover') document.getElementById('cover-file').click();
      else if (action === 'edit-book') openBookEdit();
      else if (action === 'find-metadata') findMetadata();
    });

    document.getElementById('book-content')?.addEventListener('click', (e) => {
      if (e.target.closest('.quote-link a')) return;
      const deleteBtn = e.target.closest('[data-action="delete-entry"]');
      if (deleteBtn) {
        e.stopPropagation();
        const id = deleteBtn.dataset.id;
        if (id) deleteEntry(id);
        return;
      }
      const copyBtn = e.target.closest('[data-action="copy-quote"]');
      if (copyBtn) {
        e.stopPropagation();
        const id = copyBtn.dataset.id;
        if (id) copyQuote(id);
        return;
      }
      const card = e.target.closest('[data-action="edit-entry"]');
      if (card) {
        const id = card.dataset.id;
        if (id) openEditModal(id);
      }
    });

    document.getElementById('location-suggestions')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.location-suggestion');
      if (!btn) return;
      const locInput = document.getElementById('entry-location');
      locInput.value = btn.textContent;
      locInput.focus();
    });

    document.getElementById('modal-add')?.addEventListener('click', function (e) {
      if (e.target === this) closeModal();
    });

    document.getElementById('cover-file')?.addEventListener('change', async function (e) {
      const file = e.target.files[0];
      if (!file) return;
      e.target.value = '';
      try {
        const canvas = await downscaleImage(file, 400);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
        applyOp('update-book', getCurrentBookId(), { cover: dataUrl });
        loadData();
        renderBookDetail();
        renderShelf();
        showToast('Cover image set!');
      } catch {
        showToast('Could not load image');
      }
    });
  }

  return {
    getEntryType,
    setCurrentTab,
    clearEditingEntry,
    renderBookDetail,
    openBookEdit,
    saveBookEdit,
    switchTab,
    renderBookContent,
    deleteCurrentBook,
    copyQuote,
    deleteEntry,
    openAddModal,
    openEditModal,
    closeModal,
    setType,
    saveEntry,
    populateLocationSuggestions,
    wireEvents,
  };
}
