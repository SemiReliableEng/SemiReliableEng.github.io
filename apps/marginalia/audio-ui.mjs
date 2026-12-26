/**
 * Marginalia audio capture & transcription UI module — MediaRecorder lifecycle,
 * system-audio capture detection, 16 kHz mono PCM decoding, off-thread Whisper
 * Web Worker bridge (zero-copy ArrayBuffer transfer), main-thread fallback,
 * and Gemini audio transcription.
 *
 * Extracted from index.html (Option A modularization). Zero top-level browser
 * side effects so Node unit/linkage tests can import and invoke directly.
 */
import {
  createTranscriber,
  transcribeSamples,
  resampleTo16k,
  encodeWav,
  TARGET_SAMPLE_RATE,
} from './transcribe.mjs';
import { isOfflineError } from './utils.mjs';
import { GEMINI_MODEL, GEMINI_GENERATION_CONFIG } from './ocr-ui.mjs';

// Pinned to match sw.js VENDORED — bump both together. Two non-obvious pins:
//  1) jsDelivr's /+esm endpoint, NOT the raw dist/transformers.web.js file —
//     that file has bare `import "onnxruntime-web/webgpu"` specifiers a browser
//     can't resolve without a bundler/import-map; /+esm rewrites them to
//     resolvable CDN URLs (and pulls the ORT sub-modules, SW-runtime-cached).
//  2) version 3.x, NOT 4.x — 4.2.0 ships onnxruntime-web@1.26.0-dev, which
//     can't create a session for the q8 whisper decoder ("Missing required
//     scale ... MatMulNBits"). 3.x ships a stable ORT, the proven browser combo.
export const TRANSFORMERS_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/+esm';

// System-audio capture (getDisplayMedia) only works on desktop/ChromeOS —
// Android Chrome can't capture screen/tab audio at all — so the "System audio"
// button is shown only where it can actually work.
export function systemAudioSupported(nav = globalThis.navigator) {
  return typeof nav?.mediaDevices?.getDisplayMedia === 'function'
    && !/Android|iPhone|iPad|iPod|Mobile/i.test(nav?.userAgent || '');
}

// Chunked to avoid a call-stack overflow from spreading a large byte array.
export function bytesToBase64(bytes) {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

export function initAudioUI(deps = {}, { autoBind = true } = {}) {
  const showToast = deps.showToast || (() => {});
  const updateOCRVisibility = deps.updateOCRVisibility || (() => {});
  const loadAudioEngine = deps.loadAudioEngine || (() => 'whisper');
  const loadGeminiKey = deps.loadGeminiKey || (() => '');
  const workerFactory = deps.workerFactory || null;

  let _transformers = null;
  async function loadTransformers() {
    if (!_transformers) {
      _transformers = await import(TRANSFORMERS_URL);
      _transformers.env.allowLocalModels = false;
      // GitHub Pages doesn't send COOP/COEP, so SharedArrayBuffer/threads are
      // unavailable; force single-threaded WASM rather than letting ORT probe.
      _transformers.env.backends.onnx.wasm.numThreads = 1;
    }
    return _transformers;
  }

  let _whisper = null;
  async function getWhisper(onProgress) {
    if (!_whisper) {
      const t = await loadTransformers();
      // Force the WASM backend: WebGPU auto-probing is unreliable on mobile GPUs
      // and whisper-base is small enough that WASM is fine.
      _whisper = await createTranscriber(t.pipeline, { progress_callback: onProgress, device: 'wasm' });
    }
    return _whisper;
  }

  let mediaRecorder = null;
  let recChunks = [];
  let recStream = null;
  let recTimerId = null;
  let recStart = 0;

  // One call toggles record/stop. The mic / system-audio buttons pass a source;
  // the in-bar 'Stop' button passes nothing (always stops the active recording).
  async function toggleRecording(source) {
    if (mediaRecorder && mediaRecorder.state === 'recording') {
      stopRecording();
    } else {
      await startRecording(source || 'mic');
    }
  }

  // Acquire an audio-only MediaStream from the mic or from system/tab audio.
  // getDisplayMedia won't return audio-only — it requires a video request — so
  // for 'system' we ask for video too, then immediately drop the video track and
  // keep just the audio. Returns null (after toasting) if it can't get audio.
  async function acquireAudioStream(source) {
    if (source === 'system') {
      if (!navigator.mediaDevices?.getDisplayMedia) {
        showToast('System audio capture not supported here');
        return null;
      }
      let display;
      try {
        // systemAudio:'include' nudges Chrome to offer the system-audio option.
        display = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true, systemAudio: 'include' });
      } catch {
        showToast('Screen share cancelled');
        return null;
      }
      display.getVideoTracks().forEach((t) => t.stop()); // we only want the audio
      const audio = display.getAudioTracks();
      if (!audio.length) {
        display.getTracks().forEach((t) => t.stop());
        showToast('No audio shared — re-share and tick “Share tab/system audio”');
        return null;
      }
      return new MediaStream(audio);
    }
    // mic
    if (!navigator.mediaDevices?.getUserMedia) {
      showToast('Recording not supported on this device');
      return null;
    }
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      showToast('Microphone access denied');
      return null;
    }
  }

  async function startRecording(source) {
    const stream = await acquireAudioStream(source);
    if (!stream) return;
    recStream = stream;
    // If the user ends the share from the browser's native "Stop sharing" UI
    // (system audio) or the track otherwise ends, finalize the recording.
    stream.getAudioTracks().forEach((t) => t.addEventListener('ended', () => {
      if (mediaRecorder && mediaRecorder.state === 'recording') stopRecording();
    }));
    recChunks = [];
    mediaRecorder = new MediaRecorder(stream);
    mediaRecorder.ondataavailable = (e) => { if (e.data && e.data.size) recChunks.push(e.data); };
    mediaRecorder.onstop = onRecordingStop;
    mediaRecorder.start();
    recStart = Date.now();
    setRecMode('recording');
    recTimerId = setInterval(updateRecTimer, 250);
  }

  function stopRecording() {
    if (mediaRecorder && mediaRecorder.state === 'recording') mediaRecorder.stop();
    clearInterval(recTimerId);
    recTimerId = null;
  }

  async function onRecordingStop() {
    if (recStream) recStream.getTracks().forEach((t) => t.stop());
    const type = (mediaRecorder && mediaRecorder.mimeType) || 'audio/webm';
    const blob = new Blob(recChunks, { type });
    if (!blob.size) { setRecMode('idle'); showToast('No audio recorded'); return; }
    await transcribeBlob(blob);
  }

  function updateRecTimer() {
    const secs = Math.floor((Date.now() - recStart) / 1000);
    const el = document.getElementById('rec-timer');
    if (el) el.textContent = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
  }

  // mode: 'recording' | 'processing' | 'idle'
  function setRecMode(mode, statusText) {
    const bar = document.getElementById('rec-bar');
    const ocrRow = document.getElementById('ocr-row');
    const dot = document.getElementById('rec-dot');
    const timer = document.getElementById('rec-timer');
    const status = document.getElementById('rec-status');
    const stop = document.getElementById('btn-rec-stop');
    if (!bar) return;
    if (mode === 'idle') {
      bar.style.display = 'none';
      updateOCRVisibility(); // restore the photo/record row honoring quote vs note
      return;
    }
    if (ocrRow) ocrRow.style.display = 'none';
    bar.style.display = 'flex';
    if (mode === 'recording') {
      dot.style.display = '';
      timer.style.display = '';
      stop.style.display = '';
      status.textContent = '';
    } else { // processing
      dot.style.display = 'none';
      stop.style.display = 'none';
      status.textContent = statusText || 'Transcribing…';
    }
  }

  // Decode a recorded blob to mono Float32 PCM at 16 kHz (whisper's rate, and a
  // small/clean WAV for Gemini). decodeAudioData handles the webm/opus the
  // recorder produces; we downmix and resample ourselves for determinism.
  async function decodeTo16kMono(blob) {
    const buf = await blob.arrayBuffer();
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC();
    let audioBuf;
    try {
      audioBuf = await ctx.decodeAudioData(buf);
    } finally {
      ctx.close();
    }
    const len = audioBuf.length;
    const chs = audioBuf.numberOfChannels;
    const mono = new Float32Array(len);
    for (let c = 0; c < chs; c++) {
      const d = audioBuf.getChannelData(c);
      for (let i = 0; i < len; i++) mono[i] += d[i] / chs;
    }
    return resampleTo16k(mono, audioBuf.sampleRate);
  }

  async function transcribeBlob(blob) {
    setRecMode('processing', 'Transcribing…');
    try {
      const samples = await decodeTo16kMono(blob);
      const engine = loadAudioEngine();
      let text = '';
      if (engine === 'gemini') {
        try {
          text = await transcribeWithGemini(samples);
        } catch (err) {
          if (!isOfflineError(err)) throw err;
          showToast('Gemini unreachable — using on-device Whisper');
          text = await transcribeWithWhisperLocal(samples);
        }
      } else {
        text = await transcribeWithWhisperLocal(samples);
      }
      if (text) {
        appendToEntryText(text);
        showToast('Quote transcribed!');
      } else {
        showToast('No speech detected');
      }
    } catch (err) {
      // Log the full error/stack — the toast auto-dismisses and a phone has no
      // easy console scrollback, so this is the durable diagnostic surface.
      console.error('[marginalia transcribe] failed:', err);
      showToast('Transcription failed: ' + (err && err.message || err));
    } finally {
      setRecMode('idle');
    }
  }

  let _transcribeWorker = null;
  let _workerMsgId = 0;
  const _pendingWorkerCalls = new Map();

  function getTranscribeWorker() {
    if (!_transcribeWorker && (workerFactory || typeof Worker !== 'undefined')) {
      try {
        _transcribeWorker = workerFactory
          ? workerFactory()
          : new Worker('./transcribe-worker.mjs', { type: 'module' });
        _transcribeWorker.onmessage = (e) => {
          const { id, type, progress, status, text, error } = e.data || {};
          const pending = _pendingWorkerCalls.get(id);
          if (!pending) return;
          if (type === 'progress') {
            pending.onProgress?.(progress);
          } else if (type === 'status' && status === 'transcribing') {
            pending.onTranscribing?.();
          } else if (type === 'result') {
            _pendingWorkerCalls.delete(id);
            pending.resolve(text);
          } else if (type === 'error') {
            _pendingWorkerCalls.delete(id);
            pending.reject(new Error(error));
          }
        };
        _transcribeWorker.onerror = (err) => {
          console.error('[marginalia worker error]:', err);
          for (const [, pending] of _pendingWorkerCalls.entries()) {
            pending.reject(err);
          }
          _pendingWorkerCalls.clear();
          _transcribeWorker = null;
        };
      } catch (err) {
        console.warn('[marginalia] module worker unavailable, falling back to main thread:', err);
        _transcribeWorker = null;
      }
    }
    return _transcribeWorker;
  }

  async function transcribeWithWhisperLocal(samples) {
    const worker = getTranscribeWorker();
    if (worker) {
      return new Promise((resolve, reject) => {
        const id = ++_workerMsgId;
        _pendingWorkerCalls.set(id, {
          resolve,
          reject,
          onProgress: (p) => {
            setRecMode('processing', `Downloading model… ${Math.round(p)}%`);
          },
          onTranscribing: () => {
            setRecMode('processing', 'Transcribing…');
          },
        });
        try {
          worker.postMessage({ id, type: 'transcribe', samples }, [samples.buffer]);
        } catch {
          worker.postMessage({ id, type: 'transcribe', samples });
        }
      });
    }

    const asr = await getWhisper((p) => {
      if (p.status === 'progress' && typeof p.progress === 'number') {
        setRecMode('processing', `Downloading model… ${Math.round(p.progress)}%`);
      }
    });
    setRecMode('processing', 'Transcribing…');
    return transcribeSamples(asr, samples);
  }

  async function transcribeWithGemini(samples) {
    const key = loadGeminiKey();
    if (!key) throw new Error('Gemini API key not configured');
    const base64 = bytesToBase64(encodeWav(samples, TARGET_SAMPLE_RATE));
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': key,
      },
      body: JSON.stringify({
        contents: [{ parts: [
          { inlineData: { mimeType: 'audio/wav', data: base64 } },
          { text: 'Transcribe this audio recording of a spoken book quote or note, verbatim. Use natural punctuation and capitalization. Output only the transcribed words, nothing else.' },
        ] }],
        generationConfig: GEMINI_GENERATION_CONFIG,
      }),
    });
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      throw new Error(e.error?.message || 'Gemini API error');
    }
    const data = await res.json();
    const parts = data.candidates?.[0]?.content?.parts || [];
    const text = parts.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join(' ');
    return text.trim();
  }

  // Dictation is additive: append to whatever's already in the field rather than
  // clobbering typed text (OCR replaces, but you may record several passes).
  function appendToEntryText(text) {
    const ta = document.getElementById('entry-text');
    if (!ta) return;
    const existing = ta.value.trim();
    ta.value = existing ? `${existing} ${text}` : text;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }

  if (autoBind) {
    window.toggleRecording = toggleRecording;
    window.stopRecording = stopRecording;

    // Reveal the "System audio" capture button only where getDisplayMedia audio
    // actually works (desktop/ChromeOS); it stays hidden on mobile.
    if (systemAudioSupported()) {
      const sysBtn = document.getElementById('btn-record-system');
      if (sysBtn) sysBtn.style.display = '';
    }
  }

  return {
    toggleRecording,
    stopRecording,
    startRecording,
    acquireAudioStream,
    setRecMode,
    decodeTo16kMono,
    transcribeBlob,
    getTranscribeWorker,
    transcribeWithWhisperLocal,
    transcribeWithGemini,
    appendToEntryText,
  };
}
