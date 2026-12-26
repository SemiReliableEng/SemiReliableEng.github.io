/**
 * Marginalia OCR & Gemini API settings module — Gemini key validation/storage,
 * OCR/Audio engine preferences, image downscaling, Tesseract.js OCR, Gemini
 * Vision OCR (with hybrid thinkingConfig filtering), and offline fallback.
 *
 * Extracted from index.html (Option A modularization). Zero top-level browser
 * side effects so Node unit/linkage tests can import and invoke directly.
 */
import { cleanOCRText, isOfflineError } from './utils.mjs';

export const GEMINI_SETTINGS_KEY = 'marginalia_gemini_key';
export const GEMINI_MODEL = 'gemini-4-hydrogen';
export const GEMINI_GENERATION_CONFIG = { thinkingConfig: { thinkingLevel: 'low' } };

export const OCR_ENGINE_KEY = 'marginalia_ocr_engine';
export const AUDIO_ENGINE_KEY = 'marginalia_audio_engine';

// Tesseract asset URLs. These MUST match the URLs in sw.js so the service
// worker serves them from cache when offline — Tesseract spawns a worker that
// independently fetches worker.min.js, the WASM core, and the language data,
// so all three (plus the .wasm sibling that the core JS loads) need to be
// pre-cached for the very first OCR call on a device to work offline.
export const TESSERACT_WORKER = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/worker.min.js';
export const TESSERACT_CORE   = 'https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.1/tesseract-core-simd-lstm.wasm.js';
export const TESSERACT_LANG   = 'https://tessdata.projectnaptha.com/4.0.0';

export function downscaleImage(file, maxPx) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      let { width, height } = img;
      if (width > maxPx || height > maxPx) {
        const scale = maxPx / Math.max(width, height);
        width = Math.round(width * scale);
        height = Math.round(height * scale);
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      canvas.getContext('2d').drawImage(img, 0, 0, width, height);
      resolve(canvas);
    };
    img.onerror = (err) => {
      URL.revokeObjectURL(url);
      reject(err);
    };
    img.src = url;
  });
}

export function createOcrUI({
  getEntryType = () => 'quote',
  showToast = () => {},
  updateSettingsFields = () => {},
  downscaleImageImpl = downscaleImage,
  tesseractRecognize = null,
} = {}) {
  let activeOCRBtn = null;

  function loadGeminiKey() {
    return localStorage.getItem(GEMINI_SETTINGS_KEY) || '';
  }

  function saveGeminiKey(key) {
    if (key) localStorage.setItem(GEMINI_SETTINGS_KEY, key);
    else localStorage.removeItem(GEMINI_SETTINGS_KEY);
  }

  function loadOCREngine() {
    return localStorage.getItem(OCR_ENGINE_KEY) || 'tesseract';
  }

  function saveOCREngine(val) {
    localStorage.setItem(OCR_ENGINE_KEY, val);
    updateGeminiKeyVisibility();
  }

  // Audio transcription engine (mirrors the OCR engine setting). Default to the
  // local Whisper model so the feature works with no account; 'gemini' reuses
  // the same key as OCR.
  function loadAudioEngine() {
    return localStorage.getItem(AUDIO_ENGINE_KEY) || 'whisper';
  }

  function saveAudioEngine(val) {
    localStorage.setItem(AUDIO_ENGINE_KEY, val);
    updateGeminiKeyVisibility();
  }

  // The Gemini API key is shared between OCR and audio transcription, but its
  // input lives in the Quote Scanner card. Reveal it whenever EITHER engine is
  // set to Gemini, so picking Gemini for audio alone still exposes the key field.
  function updateGeminiKeyVisibility() {
    const g = document.getElementById('gemini-key-group');
    if (g) g.style.display = (loadOCREngine() === 'gemini' || loadAudioEngine() === 'gemini') ? '' : 'none';
  }

  function updateOCRVisibility() {
    const row = document.getElementById('ocr-row');
    if (row) row.style.display = getEntryType() === 'quote' ? '' : 'none';
  }

  async function saveGeminiSettings() {
    const inputKey = document.getElementById('gemini-key').value.trim();
    const prevKey = loadGeminiKey();
    const key = inputKey || prevKey;
    if (!key) { showToast('Please enter an API key'); return; }

    const row = document.getElementById('gemini-status-row');
    const msg = document.getElementById('gemini-status-msg');
    row.style.display = 'flex';
    msg.textContent = 'Testing key…';

    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': key,
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: 'Reply with just the word OK.' }] }],
          generationConfig: GEMINI_GENERATION_CONFIG,
        }),
      });
      if (res.ok) {
        saveGeminiKey(key);
        msg.textContent = '✓ Key is valid!';
        updateSettingsFields();
      } else {
        const err = await res.json().catch(() => ({}));
        const errStatus = String(err.error?.status || '');
        const errMessage = String(err.error?.message || '');
        msg.textContent = `✗ Error: ${errMessage || `HTTP ${res.status}`}`;
        // Only wipe a previously stored key on an explicit 400/403 invalid-key
        // response when re-testing that stored key; never wipe on transient 5xx
        // or when a newly typed candidate key fails (prevKey stays intact).
        const isInvalidKey = (res.status === 400 || res.status === 403) && (
          /API_KEY_INVALID|INVALID_ARGUMENT|PERMISSION_DENIED/i.test(errStatus) ||
          /api.?key|invalid|forbidden|unauthenticated/i.test(errMessage) ||
          res.status === 403
        );
        if (isInvalidKey && prevKey && key === prevKey) {
          saveGeminiKey('');
          updateSettingsFields();
        }
      }
    } catch (e) {
      // Transient network error: preserve existing saved key (L7).
      msg.textContent = `✗ Network error: ${e.message}`;
    }
  }

  function forgetGeminiKey() {
    saveGeminiKey('');
    document.getElementById('gemini-key').value = '';
    document.getElementById('gemini-status-row').style.display = 'none';
    document.getElementById('btn-forget-gemini').style.display = 'none';
    updateSettingsFields();
    showToast('Gemini key removed');
  }

  function startOCR(mode) {
    const input = document.getElementById(mode === 'camera' ? 'ocr-camera' : 'ocr-file');
    activeOCRBtn = document.getElementById(mode === 'camera' ? 'btn-ocr-camera' : 'btn-ocr-file');
    input.value = '';
    input.click();
  }

  function handleOCRFile(e) {
    const file = e.target.files[0];
    if (!file) return;
    processOCR(file);
  }

  async function ocrWithTesseract(file) {
    const canvas = await downscaleImageImpl(file, 1500);
    const recognize = tesseractRecognize || ((c, lang, opts) => globalThis.Tesseract.recognize(c, lang, opts));
    const { data } = await recognize(canvas, 'eng', {
      workerPath: TESSERACT_WORKER,
      corePath: TESSERACT_CORE,
      langPath: TESSERACT_LANG,
    });
    return data.text?.trim();
  }

  async function ocrWithGemini(file) {
    const canvas = await downscaleImageImpl(file, 1024);
    const base64 = canvas.toDataURL('image/jpeg', 0.85).split(',')[1];
    const key = loadGeminiKey();
    if (!key) throw new Error('Gemini API key not configured');

    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': key,
      },
      body: JSON.stringify({
        contents: [{ parts: [
          { inlineData: { mimeType: 'image/jpeg', data: base64 } },
          { text: 'You are an OCR assistive tool helping a visually impaired user transcribe their own personal reading notes. Please read the text visible in this photo and transcribe it exactly. The page background will be white or black — if you see text with a colored highlight (yellow, blue, green, etc.) over it, transcribe ONLY the highlighted portion and ignore the rest. If nothing is highlighted, transcribe all visible text. Merge lines into natural paragraphs — do not insert line breaks where the original text simply wraps to the next line. Only preserve paragraph breaks where the author intended a new paragraph. Output only the transcribed text, nothing else.' },
        ] }],
        generationConfig: GEMINI_GENERATION_CONFIG,
      }),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error?.message || `Gemini API error (HTTP ${res.status})`);
    }

    const data = await res.json();
    const parts = data.candidates?.[0]?.content?.parts || [];
    const text = parts.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join('\n');
    return text.trim();
  }

  async function processOCR(file) {
    const btn = activeOCRBtn || document.getElementById('btn-ocr-camera');
    const origHTML = btn.innerHTML;
    btn.disabled = true;
    const engine = loadOCREngine();
    const setLabel = (txt) => { btn.innerHTML = `<span class="spin">⟳</span> ${txt}`; };
    setLabel(engine === 'gemini' ? 'Scanning…' : 'Reading text…');

    try {
      let raw;
      if (engine === 'gemini') {
        try {
          raw = await ocrWithGemini(file);
        } catch (err) {
          if (!isOfflineError(err)) throw err;
          showToast('Gemini unreachable — falling back to Tesseract');
          setLabel('Reading text…');
          raw = await ocrWithTesseract(file);
        }
      } else {
        raw = await ocrWithTesseract(file);
      }
      const text = raw ? cleanOCRText(raw) : '';
      if (text) {
        document.getElementById('entry-text').value = text;
        showToast('Quote extracted!');
      } else {
        showToast('No text found in image');
      }
    } catch (err) {
      showToast('Scan failed: ' + err.message);
    } finally {
      btn.disabled = false;
      btn.innerHTML = origHTML;
    }
  }

  function wireEvents() {
    document.getElementById('ocr-camera')?.addEventListener('change', handleOCRFile);
    document.getElementById('ocr-file')?.addEventListener('change', handleOCRFile);
    document.getElementById('gemini-key-group')?.addEventListener('submit', (e) => {
      e.preventDefault();
      saveGeminiSettings();
    });
  }

  return {
    loadGeminiKey,
    saveGeminiKey,
    saveGeminiSettings,
    forgetGeminiKey,
    loadOCREngine,
    saveOCREngine,
    loadAudioEngine,
    saveAudioEngine,
    updateGeminiKeyVisibility,
    updateOCRVisibility,
    startOCR,
    handleOCRFile,
    ocrWithTesseract,
    ocrWithGemini,
    processOCR,
    wireEvents,
  };
}
