(() => {
  'use strict';

  if (window.__STUDY_READER_LOADED__) return;
  window.__STUDY_READER_LOADED__ = true;

  // =========================================================================
  // Constants & Default Settings
  // =========================================================================
  const DEFAULT_SETTINGS = {
    autoPlayOnHighlight: false,
    rate: 1.0,
    pauseBetweenLines: 0.5,
    voiceURI: '',
    geminiApiKey: '',
    geminiVoice: 'Kore'
  };

  const GEMINI_VOICES = [
    { id: 'Kore', label: 'Kore — Clear & Natural (Female)' },
    { id: 'Zephyr', label: 'Zephyr — Bright & Smooth (Female)' },
    { id: 'Aoede', label: 'Aoede — Warm & Expressive (Female)' },
    { id: 'Leda', label: 'Leda — Calm & Gentle (Female)' },
    { id: 'Puck', label: 'Puck — Upbeat & Conversational (Male)' },
    { id: 'Charon', label: 'Charon — Deep & Steady (Male)' },
    { id: 'Fenrir', label: 'Fenrir — Crisp & Energetic (Male)' },
    { id: 'Orus', label: 'Orus — Authoritative & Clear (Male)' }
  ];

  const SPEED_OPTIONS = [0.75, 1.0, 1.25, 1.5, 1.75, 2.0, 2.25, 2.5];

  const BLOCK_TAGS = new Set([
    'P', 'DIV', 'LI', 'UL', 'OL', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'BLOCKQUOTE', 'PRE', 'TR', 'TD', 'TH', 'SECTION', 'ARTICLE',
    'HEADER', 'FOOTER', 'MAIN', 'ASIDE', 'NAV', 'DT', 'DD',
    'FIGCAPTION', 'ADDRESS', 'HR', 'TABLE', 'CAPTION'
  ]);

  const IGNORED_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION'
  ]);

  // =========================================================================
  // Storage Adapter (chrome.storage.local with localStorage fallback for tests)
  // =========================================================================
  const hasChromeStorage = () =>
    typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local;

  const Storage = {
    async get(keys) {
      if (hasChromeStorage()) {
        return new Promise((resolve) => {
          chrome.storage.local.get(keys, (res) => resolve(res || {}));
        });
      }
      const out = {};
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        try {
          const raw = window.localStorage.getItem('sr_' + k);
          if (raw !== null) out[k] = JSON.parse(raw);
        } catch (_e) {
          // Ignore storage errors in sandboxed iframes/pages.
        }
      }
      return out;
    },

    async set(obj) {
      if (hasChromeStorage()) {
        return new Promise((resolve) => {
          chrome.storage.local.set(obj, () => resolve());
        });
      }
      for (const [k, v] of Object.entries(obj)) {
        try {
          window.localStorage.setItem('sr_' + k, JSON.stringify(v));
        } catch (_e) {
          // Ignore storage errors.
        }
      }
    }
  };

  // =========================================================================
  // Application State
  // =========================================================================
  const state = {
    settings: { ...DEFAULT_SETTINGS },
    active: false,
    isPlaying: false,
    isPaused: false,
    isFinished: false,
    isInGap: false,
    loopLine: false,
    captionForceOpen: false,
    hasDomHighlight: false,
    savedCurrentSession: false,

    rawText: '',
    sentences: [], // [{ index, text, globalStart, globalEnd, words: [{ index, text, localStart, localEnd, globalStart, globalEnd }] }]
    currentLine: 0,
    currentWord: -1,

    domRestoreRecords: [], // [{ originalNode, insertedNodes }]
    sentenceEls: [], // sentenceEls[sIdx] = HTMLElement[]
    wordEls: Object.create(null), // wordEls['sIdx-wIdx'] = HTMLElement[]
    activeSentEls: [],
    activeWordEls: [],

    voices: [],
    playToken: 0,
    gapTimer: null,
    gapInterval: null,
    gapRemainingMs: 0,
    wordFallbackTimer: null,
    noTtsCheckTimer: null,
    keepAliveTimer: null,
    toastTimer: null,
    selectionDebounceTimer: null,
    utteranceStarted: false,
    receivedBoundary: false,
    usingSimulatedPlayback: false,
    simWordIdx: 0,
    activeAudio: null,
    audioCache: new Map()
  };

  // UI Element References
  let triggerBtn = null;
  let studyBar = null;
  let toastEl = null;
  let ui = {};

  // =========================================================================
  // Helpers
  // =========================================================================
  function isOwnUI(target) {
    if (!target || target.nodeType !== Node.ELEMENT_NODE) {
      target = target && target.parentElement;
    }
    if (!target) return false;
    return Boolean(
      target.closest('#sr-read-trigger') ||
      target.closest('#sr-study-bar') ||
      target.closest('#sr-toast')
    );
  }

  function isEditableElement(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (el.isContentEditable) return true;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  }

  function getClosestBlock(node) {
    let cur = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (BLOCK_TAGS.has(cur.tagName)) return cur;
      cur = cur.parentElement;
    }
    return document.body;
  }

  function isInsideIgnored(node) {
    let cur = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    while (cur && cur !== document.documentElement) {
      if (IGNORED_TAGS.has(cur.tagName)) return true;
      if (cur.id === 'sr-study-bar' || cur.id === 'sr-read-trigger' || cur.id === 'sr-toast') {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
  }

  function showToast(message) {
    ensureToastEl();
    toastEl.textContent = message;
    toastEl.classList.add('sr-visible');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      if (toastEl) toastEl.classList.remove('sr-visible');
    }, 2200);
  }

  // =========================================================================
  // Settings Sync
  // =========================================================================
  async function loadSettings() {
    const res = await Storage.get(['settings']);
    if (res && res.settings && typeof res.settings === 'object') {
      state.settings = {
        ...DEFAULT_SETTINGS,
        ...res.settings
      };
    }
    syncControlsWithSettings();
  }

  async function saveSettingsPatch(patch) {
    state.settings = { ...state.settings, ...patch };
    await Storage.set({ settings: state.settings });
  }

  if (hasChromeStorage() && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') return;
      if (changes.settings && changes.settings.newValue) {
        state.settings = { ...DEFAULT_SETTINGS, ...changes.settings.newValue };
        syncControlsWithSettings();
      }
    });
  }

  // =========================================================================
  // Text Tokenization: Sentences & Words
  // =========================================================================
  function tokenizeWords(sentenceText, sentenceGlobalStart) {
    const words = [];
    // Matches words including contractions/hyphens across Unicode letters & numbers
    const wordRegex = /[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/gu;
    let match;
    while ((match = wordRegex.exec(sentenceText)) !== null) {
      words.push({
        index: words.length,
        text: match[0],
        localStart: match.index,
        localEnd: match.index + match[0].length,
        globalStart: sentenceGlobalStart + match.index,
        globalEnd: sentenceGlobalStart + match.index + match[0].length
      });
    }
    // Fallback if sentence consists purely of symbols/numbers not caught
    if (words.length === 0 && sentenceText.trim().length > 0) {
      const nonWs = /\S+/g;
      while ((match = nonWs.exec(sentenceText)) !== null) {
        words.push({
          index: words.length,
          text: match[0],
          localStart: match.index,
          localEnd: match.index + match[0].length,
          globalStart: sentenceGlobalStart + match.index,
          globalEnd: sentenceGlobalStart + match.index + match[0].length
        });
      }
    }
    return words;
  }

  function segmentLineIntoSentences(lineText, lineGlobalOffset) {
    const results = [];

    if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
      try {
        const segmenter = new Intl.Segmenter(undefined, { granularity: 'sentence' });
        for (const seg of segmenter.segment(lineText)) {
          const raw = seg.segment;
          const leadingMatch = raw.match(/^\s*/);
          const trailingMatch = raw.match(/\s*$/);
          const leadLen = leadingMatch ? leadingMatch[0].length : 0;
          const trailLen = trailingMatch ? trailingMatch[0].length : 0;
          const trimmed = raw.slice(leadLen, raw.length - trailLen);
          if (!trimmed) continue;

          const gStart = lineGlobalOffset + seg.index + leadLen;
          const gEnd = gStart + trimmed.length;
          results.push({
            text: trimmed,
            globalStart: gStart,
            globalEnd: gEnd
          });
        }
        if (results.length > 0) return results;
      } catch (_err) {
        // Fall through to regex splitter
      }
    }

    // Regex fallback sentence splitter
    const regex = /[^.!?。！？]+(?:[.!?。！？]+["'”’)\]]*|$)/g;
    let m;
    while ((m = regex.exec(lineText)) !== null) {
      const raw = m[0];
      const leadLen = raw.length - raw.trimStart().length;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const gStart = lineGlobalOffset + m.index + leadLen;
      results.push({
        text: trimmed,
        globalStart: gStart,
        globalEnd: gStart + trimmed.length
      });
    }
    return results;
  }

  function splitIntoSentences(fullText) {
    const sentences = [];
    // Split on newlines first so paragraphs, headings, and list items stay distinct lines
    const lineRegex = /[^\r\n]+/g;
    let lineMatch;
    while ((lineMatch = lineRegex.exec(fullText)) !== null) {
      const lineStr = lineMatch[0];
      const lineStart = lineMatch.index;
      if (!lineStr.trim()) continue;

      const segs = segmentLineIntoSentences(lineStr, lineStart);
      for (const seg of segs) {
        const sIdx = sentences.length;
        sentences.push({
          index: sIdx,
          text: seg.text,
          globalStart: seg.globalStart,
          globalEnd: seg.globalEnd,
          words: tokenizeWords(seg.text, seg.globalStart)
        });
      }
    }
    return sentences;
  }

  // =========================================================================
  // Selection Extraction & Non-Destructive DOM Highlight Wrapping
  // =========================================================================
  function collectTextPiecesFromRange(range) {
    const pieces = [];
    let fullText = '';

    const common = range.commonAncestorContainer;
    if (!common) return { fullText: '', pieces: [] };

    if (common.nodeType === Node.TEXT_NODE) {
      if (!isInsideIgnored(common)) {
        const start = range.startOffset;
        const end = range.endOffset;
        if (end > start) {
          const text = common.nodeValue.slice(start, end);
          pieces.push({
            node: common,
            start,
            end,
            text,
            globalStart: 0,
            globalEnd: text.length
          });
          fullText = text;
        }
      }
      return { fullText, pieces };
    }

    const walker = document.createTreeWalker(
      common,
      NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
      {
        acceptNode(node) {
          if (node.nodeType === Node.ELEMENT_NODE) {
            if (IGNORED_TAGS.has(node.tagName) ||
                node.id === 'sr-study-bar' ||
                node.id === 'sr-read-trigger' ||
                node.id === 'sr-toast') {
              return NodeFilter.FILTER_REJECT;
            }
            if (node.tagName === 'BR') return NodeFilter.FILTER_ACCEPT;
            return NodeFilter.FILTER_SKIP;
          }
          if (!node.nodeValue || node.nodeValue.length === 0) {
            return NodeFilter.FILTER_SKIP;
          }
          if (isInsideIgnored(node)) return NodeFilter.FILTER_SKIP;
          return NodeFilter.FILTER_ACCEPT;
        }
      }
    );

    let prevBlock = null;
    let pendingBreak = false;
    let node;

    while ((node = walker.nextNode())) {
      if (node.nodeType === Node.ELEMENT_NODE && node.tagName === 'BR') {
        try {
          if (range.intersectsNode(node) && pieces.length > 0) {
            pendingBreak = true;
          }
        } catch (_e) {
          // Ignore range comparison error
        }
        continue;
      }

      const len = node.nodeValue.length;
      let start = 0;
      let end = len;

      try {
        if (node === range.startContainer) {
          start = range.startOffset;
        } else {
          const c0 = range.comparePoint(node, 0);
          if (c0 !== 0) continue;
          start = 0;
        }

        if (node === range.endContainer) {
          end = range.endOffset;
        } else {
          const cL = range.comparePoint(node, len);
          if (cL !== 0) continue;
          end = len;
        }
      } catch (_e) {
        continue;
      }

      if (end <= start) continue;

      const slice = node.nodeValue.slice(start, end);
      const currBlock = getClosestBlock(node);

      if (pieces.length > 0 && (pendingBreak || (prevBlock && currBlock !== prevBlock))) {
        fullText += '\n';
        pendingBreak = false;
      }

      const globalStart = fullText.length;
      fullText += slice;
      const globalEnd = fullText.length;

      pieces.push({
        node,
        start,
        end,
        text: slice,
        globalStart,
        globalEnd
      });
      prevBlock = currBlock;
    }

    return { fullText, pieces };
  }

  function wrapDomForHighlighting(pieces, sentences) {
    state.domRestoreRecords = [];
    state.sentenceEls = sentences.map(() => []);
    state.wordEls = Object.create(null);

    if (!pieces.length || !sentences.length) return false;

    for (const piece of pieces) {
      const parent = piece.node.parentNode;
      if (!parent) continue;

      const origVal = piece.node.nodeValue;
      const frag = document.createDocumentFragment();
      const insertedNodes = [];

      const pushNode = (n) => {
        insertedNodes.push(n);
        frag.appendChild(n);
      };

      // Prefix before selection in this text node
      if (piece.start > 0) {
        pushNode(document.createTextNode(origVal.slice(0, piece.start)));
      }

      // Walk global offsets within [piece.globalStart, piece.globalEnd]
      let cursor = piece.globalStart;
      const pieceEnd = piece.globalEnd;

      for (let sIdx = 0; sIdx < sentences.length; sIdx++) {
        const sent = sentences[sIdx];
        if (sent.globalEnd <= cursor) continue;
        if (sent.globalStart >= pieceEnd) break;

        // Plain gap before this sentence
        if (sent.globalStart > cursor) {
          const gapEnd = Math.min(sent.globalStart, pieceEnd);
          pushNode(document.createTextNode(
            piece.text.slice(cursor - piece.globalStart, gapEnd - piece.globalStart)
          ));
          cursor = gapEnd;
        }

        const segEnd = Math.min(sent.globalEnd, pieceEnd);

        // Now subdivide [cursor, segEnd] across the words of this sentence
        let wCursor = cursor;
        for (let wIdx = 0; wIdx < sent.words.length; wIdx++) {
          const word = sent.words[wIdx];
          if (word.globalEnd <= wCursor) continue;
          if (word.globalStart >= segEnd) break;

          // Non-word part inside sentence (spaces/punctuation)
          if (word.globalStart > wCursor) {
            const nwEnd = Math.min(word.globalStart, segEnd);
            const span = document.createElement('span');
            span.className = 'sr-sent';
            span.dataset.srSent = String(sIdx);
            span.textContent = piece.text.slice(wCursor - piece.globalStart, nwEnd - piece.globalStart);
            state.sentenceEls[sIdx].push(span);
            pushNode(span);
            wCursor = nwEnd;
          }

          // Word slice
          const wEnd = Math.min(word.globalEnd, segEnd);
          const wSpan = document.createElement('span');
          wSpan.className = 'sr-sent sr-word';
          wSpan.dataset.srSent = String(sIdx);
          wSpan.dataset.srWord = `${sIdx}-${wIdx}`;
          wSpan.textContent = piece.text.slice(wCursor - piece.globalStart, wEnd - piece.globalStart);
          state.sentenceEls[sIdx].push(wSpan);
          const key = `${sIdx}-${wIdx}`;
          if (!state.wordEls[key]) state.wordEls[key] = [];
          state.wordEls[key].push(wSpan);
          pushNode(wSpan);
          wCursor = wEnd;
        }

        // Remaining trailing punctuation inside sentence
        if (wCursor < segEnd) {
          const tailSpan = document.createElement('span');
          tailSpan.className = 'sr-sent';
          tailSpan.dataset.srSent = String(sIdx);
          tailSpan.textContent = piece.text.slice(wCursor - piece.globalStart, segEnd - piece.globalStart);
          state.sentenceEls[sIdx].push(tailSpan);
          pushNode(tailSpan);
        }

        cursor = segEnd;
      }

      // Any trailing selected whitespace after last sentence in this piece
      if (cursor < pieceEnd) {
        pushNode(document.createTextNode(
          piece.text.slice(cursor - piece.globalStart, pieceEnd - piece.globalStart)
        ));
      }

      // Suffix after selection in this text node
      if (piece.end < origVal.length) {
        pushNode(document.createTextNode(origVal.slice(piece.end)));
      }

      parent.insertBefore(frag, piece.node);
      parent.removeChild(piece.node);

      state.domRestoreRecords.push({
        originalNode: piece.node,
        insertedNodes
      });
    }

    return state.domRestoreRecords.length > 0;
  }

  function restoreDOM() {
    clearActiveHighlights();

    for (let i = state.domRestoreRecords.length - 1; i >= 0; i--) {
      const rec = state.domRestoreRecords[i];
      if (!rec.insertedNodes || rec.insertedNodes.length === 0) continue;

      // Find the first inserted node that is still attached to a parent
      let anchor = null;
      for (const n of rec.insertedNodes) {
        if (n.parentNode) {
          anchor = n;
          break;
        }
      }

      if (anchor && anchor.parentNode) {
        const parent = anchor.parentNode;
        parent.insertBefore(rec.originalNode, anchor);
        for (const n of rec.insertedNodes) {
          if (n.parentNode) n.parentNode.removeChild(n);
        }
      }
    }

    state.domRestoreRecords = [];
    state.sentenceEls = [];
    state.wordEls = Object.create(null);
    state.hasDomHighlight = false;
  }

  // =========================================================================
  // Highlighting & Auto-Scroll
  // =========================================================================
  function clearActiveWordHighlight() {
    for (const el of state.activeWordEls) {
      el.classList.remove('sr-word-active');
    }
    state.activeWordEls = [];

    if (ui.captionStrip) {
      const activeCaps = ui.captionStrip.querySelectorAll('.sr-cap-word-active');
      activeCaps.forEach((el) => el.classList.remove('sr-cap-word-active'));
    }
  }

  function clearActiveHighlights() {
    clearActiveWordHighlight();
    for (const el of state.activeSentEls) {
      el.classList.remove('sr-sent-active');
    }
    state.activeSentEls = [];
  }

  function renderCaptionForSentence(sIdx) {
    if (!ui.captionStrip) return;
    const sent = state.sentences[sIdx];
    ui.captionStrip.textContent = '';
    if (!sent) return;

    let cursor = 0;
    for (const w of sent.words) {
      if (w.localStart > cursor) {
        ui.captionStrip.appendChild(document.createTextNode(sent.text.slice(cursor, w.localStart)));
      }
      const span = document.createElement('span');
      span.className = 'sr-cap-word';
      span.dataset.capWord = String(w.index);
      span.textContent = sent.text.slice(w.localStart, w.localEnd);
      ui.captionStrip.appendChild(span);
      cursor = w.localEnd;
    }
    if (cursor < sent.text.length) {
      ui.captionStrip.appendChild(document.createTextNode(sent.text.slice(cursor)));
    }
  }

  function highlightSentence(sIdx, shouldScroll = true) {
    clearActiveHighlights();
    state.currentLine = sIdx;
    state.currentWord = -1;

    const els = state.sentenceEls[sIdx] || [];
    for (const el of els) {
      el.classList.add('sr-sent-active');
    }
    state.activeSentEls = els;

    renderCaptionForSentence(sIdx);
    updateStudyBarUI();

    if (shouldScroll && els.length > 0) {
      scrollSentenceIntoView(els[0]);
    }
  }

  function highlightWord(sIdx, wIdx) {
    if (state.currentWord === wIdx && state.currentLine === sIdx) return;
    clearActiveWordHighlight();
    state.currentWord = wIdx;

    const key = `${sIdx}-${wIdx}`;
    const els = state.wordEls[key] || [];
    for (const el of els) {
      el.classList.add('sr-word-active');
    }
    state.activeWordEls = els;

    if (ui.captionStrip) {
      const capEl = ui.captionStrip.querySelector(`.sr-cap-word[data-cap-word="${wIdx}"]`);
      if (capEl) {
        capEl.classList.add('sr-cap-word-active');
      }
    }
  }

  function scrollSentenceIntoView(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return;
    const rect = el.getBoundingClientRect();
    const barHeight = studyBar ? studyBar.offsetHeight || 88 : 88;
    const topSafe = 72;
    const bottomSafe = window.innerHeight - barHeight - 36;

    if (rect.top < topSafe || rect.bottom > bottomSafe) {
      try {
        el.scrollIntoView({
          behavior: 'smooth',
          block: 'center',
          inline: 'nearest'
        });
      } catch (_e) {
        el.scrollIntoView(true);
      }
    }
  }

  // =========================================================================
  // Voices Management (Prioritizing Natural / Neural / Google Voices)
  // =========================================================================
  function isNaturalVoice(v) {
    const name = (v && v.name) || '';
    return /\b(natural|neural|online|wavenet|studio|enhanced|premium|siri)\b/i.test(name);
  }

  function isGoogleVoice(v) {
    const name = (v && v.name) || '';
    return /\bgoogle\b/i.test(name);
  }

  function scoreVoice(v, targetLang) {
    if (!v) return -999;
    let score = 0;
    const name = v.name || '';
    const lang = (v.lang || '').toLowerCase();
    const target = (targetLang || navigator.language || 'en-US').toLowerCase();
    const targetBase = target.split('-')[0];

    if (isNaturalVoice(v)) score += 120;
    else if (isGoogleVoice(v)) score += 80;
    else if (v.localService === false) score += 50;
    else score += 10;

    // Deprioritize legacy robotic SAPI5 voices when auto-selecting
    if (/\b(david|zira|mark|heera|ravi)\b/i.test(name) && !isNaturalVoice(v)) {
      score -= 15;
    }

    if (lang === target) score += 35;
    else if (lang.startsWith(targetBase + '-') || lang === targetBase) score += 20;

    if (v.default) score += 2;
    return score;
  }

  function getTargetLanguage() {
    return (document.documentElement && document.documentElement.lang) || navigator.language || 'en-US';
  }

  function getSortedVoices(list) {
    const targetLang = getTargetLanguage();
    return [...list].sort((a, b) => {
      const diff = scoreVoice(b, targetLang) - scoreVoice(a, targetLang);
      if (diff !== 0) return diff;
      return (a.name || '').localeCompare(b.name || '');
    });
  }

  function loadVoices() {
    if (!window.speechSynthesis) return [];
    const list = window.speechSynthesis.getVoices() || [];
    state.voices = getSortedVoices(list);
    populateVoiceSelect();
    return state.voices;
  }

  function getBestNaturalVoice() {
    if (!state.voices.length) loadVoices();
    if (!state.voices.length) return null;
    // state.voices is already sorted with highest-ranked natural/language-matched voice first
    return state.voices[0] || null;
  }

  function getSelectedVoice() {
    if (!state.voices.length) loadVoices();
    if (!state.voices.length) return null;

    if (state.settings.voiceURI) {
      const exact = state.voices.find((v) => v.voiceURI === state.settings.voiceURI);
      if (exact) return exact;
    }
    return getBestNaturalVoice();
  }

  function formatVoiceLabel(v) {
    const badge = isNaturalVoice(v) || isGoogleVoice(v) ? '★ ' : '';
    const cleanName = v.name
      .replace(/\s*Online\s*\(Natural\)/i, ' (Natural)')
      .replace(/^Microsoft\s+/i, '');
    const shortName = cleanName.length > 24 ? cleanName.slice(0, 23) + '…' : cleanName;
    return `${badge}${shortName} (${v.lang})`;
  }

  function getSelectedGeminiVoice() {
    const key = (state.settings.geminiApiKey || '').trim();
    if (!key) return null;
    if (state.settings.voiceURI && state.settings.voiceURI.startsWith('gemini:')) {
      return state.settings.voiceURI.slice('gemini:'.length) || 'Kore';
    }
    if (!state.settings.voiceURI) {
      return state.settings.geminiVoice || 'Kore';
    }
    return null; // User explicitly chose a local browser voice
  }

  function populateVoiceSelect() {
    if (!ui.voiceSelect) return;
    const prevValue = state.settings.voiceURI;
    ui.voiceSelect.textContent = '';

    const hasGeminiKey = Boolean((state.settings.geminiApiKey || '').trim());

    if (hasGeminiKey) {
      const gemGroup = document.createElement('optgroup');
      gemGroup.label = 'Gemini AI Voices (Free Tier)';
      GEMINI_VOICES.forEach((gv) => {
        const opt = document.createElement('option');
        opt.value = `gemini:${gv.id}`;
        opt.textContent = `✦ ${gv.id} (AI Natural)`;
        gemGroup.appendChild(opt);
      });
      ui.voiceSelect.appendChild(gemGroup);
    }

    if (!state.voices.length && !hasGeminiKey) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'System Default';
      ui.voiceSelect.appendChild(opt);
      return;
    }

    if (state.voices.length) {
      const browserGroup = document.createElement('optgroup');
      browserGroup.label = 'Browser Voices (Offline)';

      const best = state.voices[0];
      const defaultOpt = document.createElement('option');
      defaultOpt.value = hasGeminiKey ? '__browser_auto__' : '';
      if (best) {
        const bestShort = best.name
          .replace(/\s*Online\s*\(Natural\)/i, '')
          .replace(/^Microsoft\s+/i, '');
        defaultOpt.textContent = `Auto: ${bestShort.slice(0, 18)}`;
      } else {
        defaultOpt.textContent = 'Auto (Best Natural)';
      }
      browserGroup.appendChild(defaultOpt);

      state.voices.forEach((v) => {
        const opt = document.createElement('option');
        opt.value = v.voiceURI;
        opt.textContent = formatVoiceLabel(v);
        browserGroup.appendChild(opt);
      });
      ui.voiceSelect.appendChild(browserGroup);
    }

    if (prevValue && prevValue.startsWith('gemini:') && hasGeminiKey) {
      ui.voiceSelect.value = prevValue;
    } else if (!prevValue && hasGeminiKey) {
      ui.voiceSelect.value = `gemini:${state.settings.geminiVoice || 'Kore'}`;
    } else if (prevValue && state.voices.some((v) => v.voiceURI === prevValue)) {
      ui.voiceSelect.value = prevValue;
    } else {
      ui.voiceSelect.value = hasGeminiKey ? `gemini:${state.settings.geminiVoice || 'Kore'}` : '';
    }
  }

  if (window.speechSynthesis) {
    loadVoices();
    window.speechSynthesis.addEventListener('voiceschanged', loadVoices);
  }

  // =========================================================================
  // Speech Engine (Line-by-Line + Hybrid Word-by-Word Highlighting)
  // =========================================================================
  function clearSpeechTimers() {
    clearTimeout(state.gapTimer);
    clearInterval(state.gapInterval);
    clearTimeout(state.wordFallbackTimer);
    clearTimeout(state.noTtsCheckTimer);
    clearInterval(state.keepAliveTimer);
    state.gapTimer = null;
    state.gapInterval = null;
    state.wordFallbackTimer = null;
    state.noTtsCheckTimer = null;
    state.keepAliveTimer = null;
    state.isInGap = false;
    state.gapRemainingMs = 0;
  }

  function findWordIndexForCharIndex(words, charIndex) {
    if (!words.length) return -1;
    // Exact containment
    for (let i = 0; i < words.length; i++) {
      if (charIndex >= words[i].localStart && charIndex < words[i].localEnd) {
        return i;
      }
    }
    // Nearest upcoming word (when charIndex lands on leading punctuation/whitespace)
    for (let i = 0; i < words.length; i++) {
      if (words[i].localStart >= charIndex) {
        return i;
      }
    }
    return words.length - 1;
  }

  function estimateWordDurationMs(wordText, rate) {
    // Baseline ~165 WPM adjusted by word length
    const baseMs = Math.max(180, Math.min(720, 120 + wordText.length * 46));
    return Math.round(baseMs / (rate || 1));
  }

  function scheduleWordFallback(token, sIdx, startWordIdx, completeSentenceWhenDone) {
    clearTimeout(state.wordFallbackTimer);
    if (token !== state.playToken || !state.active || state.isPaused) return;
    if (state.receivedBoundary && !completeSentenceWhenDone) return;

    const sent = state.sentences[sIdx];
    if (!sent || !sent.words.length) {
      if (completeSentenceWhenDone) {
        state.wordFallbackTimer = setTimeout(() => {
          if (token === state.playToken && state.active && !state.isPaused) {
            handleSentenceEnded(token, sIdx);
          }
        }, Math.round(500 / (state.settings.rate || 1)));
      }
      return;
    }

    if (startWordIdx >= sent.words.length) {
      if (completeSentenceWhenDone) {
        handleSentenceEnded(token, sIdx);
      }
      return;
    }

    state.simWordIdx = startWordIdx;
    highlightWord(sIdx, startWordIdx);

    const dur = estimateWordDurationMs(sent.words[startWordIdx].text, state.settings.rate);
    state.wordFallbackTimer = setTimeout(() => {
      if (token !== state.playToken || !state.active || state.isPaused) return;
      if (state.receivedBoundary && !completeSentenceWhenDone) return;
      scheduleWordFallback(token, sIdx, startWordIdx + 1, completeSentenceWhenDone);
    }, dur);
  }

  function stopActiveAudio() {
    if (state.activeAudio) {
      try {
        state.activeAudio.onended = null;
        state.activeAudio.onerror = null;
        state.activeAudio.ontimeupdate = null;
        state.activeAudio.pause();
        state.activeAudio.src = '';
      } catch (_e) {
        // Ignore audio cleanup errors
      }
      state.activeAudio = null;
    }
  }

  function clearAudioCache() {
    for (const entry of state.audioCache.values()) {
      if (entry && entry.blobUrl) {
        try {
          URL.revokeObjectURL(entry.blobUrl);
        } catch (_e) {
          // Ignore
        }
      }
    }
    state.audioCache.clear();
  }

  function base64ToBlobUrl(base64, mimeType) {
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    const blob = new Blob([bytes], { type: mimeType || 'audio/wav' });
    return URL.createObjectURL(blob);
  }

  function fetchGeminiAudioUrl(text, voice) {
    const apiKey = (state.settings.geminiApiKey || '').trim();
    if (!apiKey || typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) {
      return Promise.reject(new Error('Gemini API key or extension runtime unavailable'));
    }

    const cacheKey = `${voice}::${text}`;
    const existing = state.audioCache.get(cacheKey);
    if (existing) {
      if (existing.blobUrl) return Promise.resolve(existing.blobUrl);
      if (existing.promise) return existing.promise;
    }

    const promise = new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(
        {
          type: 'SR_GEMINI_TTS',
          apiKey,
          text,
          voice
        },
        (resp) => {
          if (chrome.runtime.lastError) {
            state.audioCache.delete(cacheKey);
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          if (!resp || !resp.ok || !resp.base64) {
            state.audioCache.delete(cacheKey);
            reject(new Error((resp && resp.error) || 'Gemini TTS failed'));
            return;
          }
          const blobUrl = base64ToBlobUrl(resp.base64, resp.mimeType);
          state.audioCache.set(cacheKey, { blobUrl });
          resolve(blobUrl);
        }
      );
    });

    state.audioCache.set(cacheKey, { promise });
    return promise;
  }

  function prefetchGeminiSentence(sIdx, voice) {
    if (!voice || sIdx < 0 || sIdx >= state.sentences.length) return;
    const nextSent = state.sentences[sIdx];
    if (nextSent && nextSent.text) {
      fetchGeminiAudioUrl(nextSent.text, voice).catch(() => {});
    }
  }

  function syncWordFromAudioProgress(sIdx, sent, currentTime, duration) {
    if (!sent.words.length || !duration || !Number.isFinite(duration)) return;
    const progress = clamp(currentTime / duration, 0, 0.9999);
    const totalWeight = sent.words.reduce((acc, w) => acc + Math.max(2, w.text.length + 1), 0);
    const targetWeight = progress * totalWeight;
    let acc = 0;
    for (let i = 0; i < sent.words.length; i++) {
      acc += Math.max(2, sent.words[i].text.length + 1);
      if (acc >= targetWeight) {
        highlightWord(sIdx, i);
        return;
      }
    }
    highlightWord(sIdx, sent.words.length - 1);
  }

  async function speakWithGeminiAudio(token, sIdx, geminiVoice) {
    const sent = state.sentences[sIdx];
    if (!sent) return;

    if (ui.statusPill) {
      ui.statusPill.textContent = 'AI Voice…';
      ui.statusPill.classList.add('sr-show');
    }

    try {
      const blobUrl = await fetchGeminiAudioUrl(sent.text, geminiVoice);
      if (token !== state.playToken || !state.active) return;

      if (ui.statusPill && !state.isPaused && !state.isInGap) {
        ui.statusPill.classList.remove('sr-show');
      }

      // Pre-fetch the next sentence while this one plays
      prefetchGeminiSentence(sIdx + 1, geminiVoice);

      const audio = new Audio(blobUrl);
      audio.playbackRate = state.settings.rate || 1.0;
      state.activeAudio = audio;

      audio.ontimeupdate = () => {
        if (token !== state.playToken || state.isPaused) return;
        syncWordFromAudioProgress(sIdx, sent, audio.currentTime, audio.duration);
      };

      audio.onended = () => {
        if (token !== state.playToken) return;
        state.activeAudio = null;
        clearSpeechTimers();
        handleSentenceEnded(token, sIdx);
      };

      audio.onerror = () => {
        if (token !== state.playToken) return;
        state.activeAudio = null;
        showToast('Gemini audio error — falling back to browser voice');
        speakWithBrowserTTS(token, sIdx);
      };

      if (!state.isPaused) {
        await audio.play();
      }
    } catch (err) {
      if (token !== state.playToken || !state.active) return;
      if (ui.statusPill) ui.statusPill.classList.remove('sr-show');
      showToast(`Gemini TTS: ${err.message || 'error'} — using browser voice`);
      speakWithBrowserTTS(token, sIdx);
    }
  }

  function speakSentence(sIdx) {
    if (!state.active || sIdx < 0 || sIdx >= state.sentences.length) return;

    state.playToken += 1;
    const token = state.playToken;

    clearSpeechTimers();
    stopActiveAudio();
    if (window.speechSynthesis) {
      try {
        window.speechSynthesis.cancel();
      } catch (_e) {
        // Ignore cancel errors
      }
    }

    state.isPlaying = true;
    state.isPaused = false;
    state.isFinished = false;
    state.utteranceStarted = false;
    state.receivedBoundary = false;
    state.usingSimulatedPlayback = false;
    state.simWordIdx = 0;

    highlightSentence(sIdx, true);

    const sent = state.sentences[sIdx];
    if (sent.words.length > 0) {
      highlightWord(sIdx, 0);
    }

    const geminiVoice = getSelectedGeminiVoice();
    if (geminiVoice) {
      updateStudyBarUI();
      speakWithGeminiAudio(token, sIdx, geminiVoice);
      return;
    }

    speakWithBrowserTTS(token, sIdx);
  }

  function speakWithBrowserTTS(token, sIdx) {
    const sent = state.sentences[sIdx];
    if (!sent) return;

    if (!window.speechSynthesis || typeof SpeechSynthesisUtterance === 'undefined') {
      state.usingSimulatedPlayback = true;
      scheduleWordFallback(token, sIdx, 0, true);
      updateStudyBarUI();
      return;
    }

    const utterance = new SpeechSynthesisUtterance(sent.text);
    utterance.rate = state.settings.rate || 1.0;
    utterance.pitch = 1.0;

    const voice = getSelectedVoice();
    if (voice) {
      utterance.voice = voice;
      utterance.lang = voice.lang;
    }

    utterance.onstart = () => {
      if (token !== state.playToken) return;
      state.utteranceStarted = true;
      state.usingSimulatedPlayback = false;
      clearTimeout(state.noTtsCheckTimer);

      if (sent.words.length > 0) {
        highlightWord(sIdx, 0);
        // Start gentle fallback timer if voice doesn't emit onboundary (e.g., cloud voices)
        clearTimeout(state.wordFallbackTimer);
        const firstDur = estimateWordDurationMs(sent.words[0].text, state.settings.rate);
        state.wordFallbackTimer = setTimeout(() => {
          if (token === state.playToken && !state.receivedBoundary && !state.isPaused) {
            scheduleWordFallback(token, sIdx, 1, false);
          }
        }, Math.max(360, firstDur));
      }

      // Chrome 15-second speechSynthesis hang workaround for long sentences
      clearInterval(state.keepAliveTimer);
      state.keepAliveTimer = setInterval(() => {
        if (token !== state.playToken || state.isPaused || !state.isPlaying) {
          clearInterval(state.keepAliveTimer);
          return;
        }
        if (window.speechSynthesis.speaking && !window.speechSynthesis.paused) {
          window.speechSynthesis.pause();
          window.speechSynthesis.resume();
        }
      }, 12000);
    };

    utterance.onboundary = (event) => {
      if (token !== state.playToken || state.isPaused) return;
      if (event.name === 'word' || typeof event.charIndex === 'number') {
        state.receivedBoundary = true;
        clearTimeout(state.wordFallbackTimer);
        const wIdx = findWordIndexForCharIndex(sent.words, event.charIndex);
        if (wIdx >= 0) {
          highlightWord(sIdx, wIdx);
        }
      }
    };

    utterance.onend = () => {
      if (token !== state.playToken) return;
      clearSpeechTimers();
      handleSentenceEnded(token, sIdx);
    };

    utterance.onerror = (event) => {
      if (token !== state.playToken) return;
      // 'interrupted' and 'canceled' happen normally on seek/stop
      if (event && (event.error === 'interrupted' || event.error === 'canceled')) {
        return;
      }
      clearSpeechTimers();
      // Fallback to silent paced highlight if TTS engine errored (e.g., no OS TTS)
      state.usingSimulatedPlayback = true;
      scheduleWordFallback(token, sIdx, Math.max(0, state.currentWord), true);
    };

    try {
      window.speechSynthesis.speak(utterance);
    } catch (_e) {
      state.usingSimulatedPlayback = true;
      scheduleWordFallback(token, sIdx, 0, true);
      updateStudyBarUI();
      return;
    }

    // Safety net for headless browsers / systems with zero TTS voices where speak() is a no-op
    state.noTtsCheckTimer = setTimeout(() => {
      if (token !== state.playToken || state.utteranceStarted || state.isPaused) return;
      const voicesNow = window.speechSynthesis.getVoices ? window.speechSynthesis.getVoices() : [];
      if (voicesNow.length === 0 && !window.speechSynthesis.speaking) {
        state.usingSimulatedPlayback = true;
        scheduleWordFallback(token, sIdx, 0, true);
      }
    }, 900);

    updateStudyBarUI();
  }

  function handleSentenceEnded(token, finishedIdx) {
    if (token !== state.playToken || !state.active) return;

    const pauseSec = Number(state.settings.pauseBetweenLines) || 0;

    if (state.loopLine) {
      const waitMs = Math.max(150, Math.round(pauseSec * 1000));
      startInterLineGap(token, finishedIdx, waitMs, true);
      return;
    }

    if (finishedIdx < state.sentences.length - 1) {
      const waitMs = Math.round(pauseSec * 1000);
      if (waitMs > 0) {
        startInterLineGap(token, finishedIdx + 1, waitMs, false);
      } else {
        speakSentence(finishedIdx + 1);
      }
    } else {
      // Finished reading all lines
      state.isPlaying = false;
      state.isPaused = false;
      state.isFinished = true;
      clearActiveWordHighlight();
      updateStudyBarUI();
    }
  }

  function startInterLineGap(token, nextIdx, waitMs, isLoop) {
    state.isInGap = true;
    state.gapRemainingMs = waitMs;
    const endAt = Date.now() + waitMs;
    updateStudyBarUI();

    clearInterval(state.gapInterval);
    state.gapInterval = setInterval(() => {
      if (token !== state.playToken || !state.isInGap || state.isPaused) {
        clearInterval(state.gapInterval);
        return;
      }
      state.gapRemainingMs = Math.max(0, endAt - Date.now());
      updateGapPill();
    }, 100);

    clearTimeout(state.gapTimer);
    state.gapTimer = setTimeout(() => {
      if (token !== state.playToken || !state.active || state.isPaused) return;
      clearSpeechTimers();
      speakSentence(nextIdx);
    }, waitMs);

    if (ui.statusPill && waitMs >= 250) {
      ui.statusPill.textContent = isLoop
        ? `Loop ${(waitMs / 1000).toFixed(1)}s`
        : `Gap ${(waitMs / 1000).toFixed(1)}s`;
      ui.statusPill.classList.add('sr-show');
    }
  }

  function updateGapPill() {
    if (!ui.statusPill) return;
    if (!state.isInGap) {
      ui.statusPill.classList.remove('sr-show');
      return;
    }
    const label = state.loopLine ? 'Loop' : 'Gap';
    ui.statusPill.textContent = `${label} ${(state.gapRemainingMs / 1000).toFixed(1)}s`;
    ui.statusPill.classList.add('sr-show');
  }

  function togglePlayPause() {
    if (!state.active) return;

    if (state.isFinished) {
      speakSentence(0);
      return;
    }

    if (state.isPlaying && !state.isPaused) {
      // Pause
      state.isPaused = true;
      state.isPlaying = false;
      clearTimeout(state.wordFallbackTimer);
      clearTimeout(state.gapTimer);
      clearInterval(state.gapInterval);
      clearInterval(state.keepAliveTimer);

      if (state.activeAudio) {
        try {
          state.activeAudio.pause();
        } catch (_e) {
          // Ignore
        }
      }

      if (window.speechSynthesis && window.speechSynthesis.speaking) {
        try {
          window.speechSynthesis.pause();
        } catch (_e) {
          // Ignore pause error
        }
      }
      updateStudyBarUI();
    } else if (state.isPaused) {
      // Resume
      state.isPaused = false;
      state.isPlaying = true;

      if (state.isInGap) {
        const nextIdx = state.loopLine
          ? state.currentLine
          : Math.min(state.currentLine + 1, state.sentences.length - 1);
        startInterLineGap(state.playToken, nextIdx, Math.max(150, state.gapRemainingMs), state.loopLine);
        updateStudyBarUI();
        return;
      }

      if (state.activeAudio) {
        state.activeAudio.playbackRate = state.settings.rate || 1.0;
        state.activeAudio.play().catch(() => {});
        updateStudyBarUI();
        return;
      }

      if (state.usingSimulatedPlayback) {
        scheduleWordFallback(state.playToken, state.currentLine, state.simWordIdx, true);
        updateStudyBarUI();
        return;
      }

      if (window.speechSynthesis && window.speechSynthesis.paused) {
        try {
          window.speechSynthesis.resume();
          updateStudyBarUI();
          return;
        } catch (_e) {
          // Fallback to restarting current line cleanly
        }
      }

      speakSentence(state.currentLine);
    } else {
      speakSentence(state.currentLine);
    }
  }

  function goToPreviousLine() {
    if (!state.active || !state.sentences.length) return;
    const prev = Math.max(0, state.currentLine - 1);
    speakSentence(prev);
  }

  function goToNextLine() {
    if (!state.active || !state.sentences.length) return;
    const next = Math.min(state.sentences.length - 1, state.currentLine + 1);
    speakSentence(next);
  }

  function toggleLoopLine() {
    if (!state.active) return;
    state.loopLine = !state.loopLine;
    updateStudyBarUI();
    showToast(state.loopLine ? 'Loop current line: ON' : 'Loop current line: OFF');
  }

  function stopAndClose() {
    state.playToken += 1;
    clearSpeechTimers();
    stopActiveAudio();
    clearAudioCache();

    if (window.speechSynthesis) {
      try {
        window.speechSynthesis.cancel();
      } catch (_e) {
        // Ignore
      }
    }

    restoreDOM();

    state.active = false;
    state.isPlaying = false;
    state.isPaused = false;
    state.isFinished = false;
    state.loopLine = false;
    state.captionForceOpen = false;
    state.savedCurrentSession = false;
    state.rawText = '';
    state.sentences = [];
    state.currentLine = 0;
    state.currentWord = -1;

    if (studyBar) {
      studyBar.classList.remove('sr-visible');
    }
    hideTriggerButton();
  }

  // =========================================================================
  // Save Highlight to Study Deck
  // =========================================================================
  async function saveCurrentToDeck() {
    const text = state.rawText.trim();
    if (!text) return;

    const res = await Storage.get(['studyDeck']);
    const deck = Array.isArray(res.studyDeck) ? res.studyDeck : [];

    // Avoid duplicate consecutive save of identical snippet on same page
    const alreadyExists = deck.some(
      (item) => item.text === text && item.url === window.location.href
    );

    if (!alreadyExists) {
      const entry = {
        id: 'sr_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
        text,
        title: document.title || window.location.hostname || 'Saved Snippet',
        url: window.location.href,
        createdAt: Date.now()
      };
      deck.unshift(entry);
      // Keep deck tidy (max 200 items)
      if (deck.length > 200) deck.length = 200;
      await Storage.set({ studyDeck: deck });
    }

    state.savedCurrentSession = true;
    updateStudyBarUI();
    showToast(alreadyExists ? 'Already in your Study Deck' : 'Saved highlight to Study Deck');
  }

  // =========================================================================
  // Starting Playback from Selection (Standard, Textarea, Google Docs)
  // =========================================================================
  function getSelectedTextFallback() {
    // 1. Textarea / Input selection
    const activeEl = document.activeElement;
    if (activeEl && (activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'INPUT')) {
      try {
        const s = activeEl.selectionStart;
        const e = activeEl.selectionEnd;
        if (typeof s === 'number' && typeof e === 'number' && e > s) {
          return activeEl.value.slice(s, e);
        }
      } catch (_e) {
        // Non-text input types throw on selectionStart
      }
    }

    // 2. Google Docs accessible text target iframe fallback
    if (window.location.hostname.includes('docs.google.com')) {
      try {
        const iframe = document.querySelector('.docs-texteventtarget-iframe');
        if (iframe && iframe.contentDocument) {
          const t = iframe.contentDocument.body && iframe.contentDocument.body.innerText;
          if (t && t.trim().length > 0) return t.trim();
        }
      } catch (_e) {
        // Cross-origin or unavailable
      }
    }

    // 3. Standard selection string
    const sel = window.getSelection();
    if (sel && sel.toString().trim()) {
      return sel.toString();
    }

    return '';
  }

  function startReading(fallbackText = '') {
    hideTriggerButton();

    // Capture selection BEFORE stopping previous session (in case user selected new text while bar was open)
    const sel = window.getSelection();
    let capturedRange = null;
    if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
      const candidate = sel.getRangeAt(0);
      if (!isOwnUI(candidate.commonAncestorContainer)) {
        capturedRange = candidate.cloneRange();
      }
    }

    const fallbackCaptured = fallbackText || getSelectedTextFallback();

    // If there is an active session, cleanly restore DOM first so we never nest spans.
    // Capture plain text beforehand as a fallback in case the new selection overlapped the old spans.
    const plainSelectionBeforeRestore = capturedRange ? capturedRange.toString() : '';

    if (state.active) {
      stopAndClose();
    }

    let fullText = '';
    let pieces = [];
    let domWrapped = false;

    if (
      capturedRange &&
      capturedRange.startContainer &&
      capturedRange.startContainer.isConnected &&
      capturedRange.endContainer &&
      capturedRange.endContainer.isConnected
    ) {
      const collected = collectTextPiecesFromRange(capturedRange);
      fullText = collected.fullText;
      pieces = collected.pieces;
    }

    if (!fullText.trim()) {
      fullText = (plainSelectionBeforeRestore || fallbackCaptured || '').trim();
      pieces = [];
    }

    if (!fullText.trim()) {
      showToast('Highlight some text first to start StudyRead');
      return;
    }

    const sentences = splitIntoSentences(fullText);
    if (!sentences.length) {
      showToast('No readable sentences found in selection');
      return;
    }

    // Remove native blue selection highlight so our soft sentence + word highlight looks crisp
    if (pieces.length > 0 && sel) {
      try {
        sel.removeAllRanges();
      } catch (_e) {
        // Ignore
      }
      domWrapped = wrapDomForHighlighting(pieces, sentences);
    }

    state.active = true;
    state.rawText = fullText;
    state.sentences = sentences;
    state.currentLine = 0;
    state.currentWord = -1;
    state.hasDomHighlight = domWrapped;
    state.captionForceOpen = !domWrapped;
    state.savedCurrentSession = false;
    state.loopLine = false;

    ensureStudyBar();
    loadVoices();
    syncControlsWithSettings();
    studyBar.classList.add('sr-visible');

    speakSentence(0);
  }

  // =========================================================================
  // UI Construction: Floating Trigger Button, Study Control Bar, Toast
  // =========================================================================
  function ensureToastEl() {
    if (toastEl && document.documentElement.contains(toastEl)) return;
    toastEl = document.createElement('div');
    toastEl.id = 'sr-toast';
    toastEl.setAttribute('role', 'status');
    toastEl.setAttribute('aria-live', 'polite');
    document.documentElement.appendChild(toastEl);
  }

  function ensureTriggerButton() {
    if (triggerBtn && document.documentElement.contains(triggerBtn)) return;
    triggerBtn = document.createElement('button');
    triggerBtn.id = 'sr-read-trigger';
    triggerBtn.type = 'button';
    triggerBtn.title = 'Study Read Selection (Alt+R)';
    triggerBtn.innerHTML = '<span class="sr-play-glyph" aria-hidden="true">▶</span><span>Read</span>';

    // Prevent mousedown from collapsing the active selection!
    triggerBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });

    triggerBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      startReading();
    });

    document.documentElement.appendChild(triggerBtn);
  }

  function showTriggerButtonNearSelection() {
    ensureTriggerButton();
    const sel = window.getSelection();
    let rect = null;

    if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
      const range = sel.getRangeAt(0);
      const rects = range.getClientRects();
      for (let i = rects.length - 1; i >= 0; i--) {
        if (rects[i].width > 0 || rects[i].height > 0) {
          rect = rects[i];
          break;
        }
      }
      if (!rect) rect = range.getBoundingClientRect();
    } else if (document.activeElement && (document.activeElement.tagName === 'TEXTAREA' || document.activeElement.tagName === 'INPUT')) {
      rect = document.activeElement.getBoundingClientRect();
    }

    if (!rect || (rect.width === 0 && rect.height === 0)) {
      hideTriggerButton();
      return;
    }

    triggerBtn.classList.add('sr-visible');
    const btnW = triggerBtn.offsetWidth || 76;
    const btnH = triggerBtn.offsetHeight || 30;

    let left = rect.right + 8;
    let top = rect.bottom + 8;

    if (left + btnW > window.innerWidth - 10) {
      left = Math.max(10, rect.right - btnW);
    }
    if (top + btnH > window.innerHeight - 10) {
      top = Math.max(10, rect.top - btnH - 8);
    }

    triggerBtn.style.left = `${clamp(left, 10, window.innerWidth - btnW - 10)}px`;
    triggerBtn.style.top = `${clamp(top, 10, window.innerHeight - btnH - 10)}px`;
  }

  function hideTriggerButton() {
    if (triggerBtn) {
      triggerBtn.classList.remove('sr-visible');
    }
  }

  function ensureStudyBar() {
    if (studyBar && document.documentElement.contains(studyBar)) return;

    studyBar = document.createElement('div');
    studyBar.id = 'sr-study-bar';
    studyBar.setAttribute('role', 'region');
    studyBar.setAttribute('aria-label', 'StudyRead Playback Controls');

    const speedOptionsHtml = SPEED_OPTIONS.map(
      (s) => `<option value="${s}">${s.toFixed(2).replace(/\.00$/, '.0').replace(/\.50$/, '.5')}x</option>`
    ).join('');

    studyBar.innerHTML = `
      <div class="sr-progress-track"><div class="sr-progress-fill" data-sr="progress"></div></div>
      <div class="sr-caption-strip" data-sr="caption"></div>
      <div class="sr-controls-row">
        <div class="sr-group">
          <button type="button" class="sr-btn" data-sr="prev" title="Previous Line (←)" aria-label="Previous Line">⏮</button>
          <button type="button" class="sr-btn sr-btn-primary" data-sr="playPause" title="Play / Pause (Space)" aria-label="Play or Pause">⏸</button>
          <button type="button" class="sr-btn" data-sr="next" title="Next Line (→)" aria-label="Next Line">⏭</button>
        </div>

        <div class="sr-counter">
          <span data-sr="counter">1 / 1</span>
          <span class="sr-status-pill" data-sr="statusPill"></span>
        </div>

        <div class="sr-divider"></div>

        <button type="button" class="sr-btn" data-sr="loop" title="Loop Current Line (L)" aria-pressed="false">🔁 Loop</button>

        <label class="sr-field" title="Pause between lines (0s to 3s)">
          <span class="sr-field-label">Pause</span>
          <input type="range" class="sr-range" data-sr="gap" min="0" max="3" step="0.5" value="0.5" aria-label="Pause between lines in seconds">
          <span class="sr-val" data-sr="gapVal">0.5s</span>
        </label>

        <label class="sr-field" title="Reading speed">
          <span class="sr-field-label">Speed</span>
          <select class="sr-select" data-sr="speed" aria-label="Reading speed">
            ${speedOptionsHtml}
          </select>
        </label>

        <label class="sr-field" title="Voice selector">
          <span class="sr-field-label">Voice</span>
          <select class="sr-select" data-sr="voice" aria-label="Voice selector">
            <option value="">Default Voice</option>
          </select>
        </label>

        <div class="sr-spacer"></div>

        <div class="sr-group">
          <button type="button" class="sr-btn" data-sr="captionToggle" title="Toggle live line caption" aria-label="Toggle Caption">CC</button>
          <button type="button" class="sr-btn" data-sr="save" title="Save Highlight to Study Deck">☆ Save</button>
          <button type="button" class="sr-btn sr-btn-close" data-sr="close" title="Stop & Close (Esc)" aria-label="Stop and Close">✕</button>
        </div>
      </div>
    `;

    ui = {
      progress: studyBar.querySelector('[data-sr="progress"]'),
      captionStrip: studyBar.querySelector('[data-sr="caption"]'),
      prevBtn: studyBar.querySelector('[data-sr="prev"]'),
      playPauseBtn: studyBar.querySelector('[data-sr="playPause"]'),
      nextBtn: studyBar.querySelector('[data-sr="next"]'),
      counter: studyBar.querySelector('[data-sr="counter"]'),
      statusPill: studyBar.querySelector('[data-sr="statusPill"]'),
      loopBtn: studyBar.querySelector('[data-sr="loop"]'),
      gapInput: studyBar.querySelector('[data-sr="gap"]'),
      gapVal: studyBar.querySelector('[data-sr="gapVal"]'),
      speedSelect: studyBar.querySelector('[data-sr="speed"]'),
      voiceSelect: studyBar.querySelector('[data-sr="voice"]'),
      captionToggleBtn: studyBar.querySelector('[data-sr="captionToggle"]'),
      saveBtn: studyBar.querySelector('[data-sr="save"]'),
      closeBtn: studyBar.querySelector('[data-sr="close"]')
    };

    // Wire events
    ui.prevBtn.addEventListener('click', () => goToPreviousLine());
    ui.playPauseBtn.addEventListener('click', () => togglePlayPause());
    ui.nextBtn.addEventListener('click', () => goToNextLine());
    ui.loopBtn.addEventListener('click', () => toggleLoopLine());

    ui.gapInput.addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      ui.gapVal.textContent = `${val.toFixed(1)}s`;
      saveSettingsPatch({ pauseBetweenLines: val });
    });

    ui.speedSelect.addEventListener('change', (e) => {
      const rate = parseFloat(e.target.value) || 1.0;
      saveSettingsPatch({ rate });
      if (state.activeAudio) {
        state.activeAudio.playbackRate = rate;
        return;
      }
      if (state.active && (state.isPlaying || state.isInGap)) {
        speakSentence(state.currentLine);
      }
    });

    ui.voiceSelect.addEventListener('change', (e) => {
      const rawVal = e.target.value || '';
      if (rawVal === '__browser_auto__') {
        saveSettingsPatch({ voiceURI: '__browser_auto__' });
      } else if (rawVal.startsWith('gemini:')) {
        const gVoice = rawVal.slice('gemini:'.length) || 'Kore';
        saveSettingsPatch({ voiceURI: rawVal, geminiVoice: gVoice });
      } else {
        saveSettingsPatch({ voiceURI: rawVal });
      }
      if (state.active && (state.isPlaying || state.isInGap)) {
        speakSentence(state.currentLine);
      }
    });

    ui.captionToggleBtn.addEventListener('click', () => {
      state.captionForceOpen = !state.captionForceOpen;
      updateStudyBarUI();
    });

    ui.saveBtn.addEventListener('click', () => saveCurrentToDeck());
    ui.closeBtn.addEventListener('click', () => stopAndClose());

    // Prevent clicks on study bar from disturbing selection on page
    studyBar.addEventListener('mousedown', (e) => {
      e.stopPropagation();
    });

    document.documentElement.appendChild(studyBar);
    populateVoiceSelect();
  }

  function syncControlsWithSettings() {
    if (!studyBar) return;
    if (ui.gapInput && ui.gapVal) {
      const g = Number(state.settings.pauseBetweenLines) || 0;
      ui.gapInput.value = String(g);
      ui.gapVal.textContent = `${g.toFixed(1)}s`;
    }
    if (ui.speedSelect) {
      const r = Number(state.settings.rate) || 1.0;
      ui.speedSelect.value = String(r);
    }
    if (ui.voiceSelect && state.settings.voiceURI !== undefined) {
      populateVoiceSelect();
    }
  }

  function updateStudyBarUI() {
    if (!studyBar) return;
    const total = state.sentences.length || 1;
    const currentDisplay = Math.min(state.currentLine + 1, total);

    ui.counter.textContent = `${currentDisplay} / ${total}`;
    const pct = state.isFinished ? 100 : (currentDisplay / total) * 100;
    ui.progress.style.width = `${pct}%`;

    ui.playPauseBtn.textContent = state.isPlaying ? '⏸' : '▶';
    ui.playPauseBtn.title = state.isPlaying ? 'Pause (Space)' : (state.isFinished ? 'Replay (Space)' : 'Play (Space)');

    ui.prevBtn.disabled = state.currentLine <= 0;
    ui.nextBtn.disabled = state.currentLine >= total - 1;

    ui.loopBtn.classList.toggle('sr-btn-active', state.loopLine);
    ui.loopBtn.setAttribute('aria-pressed', String(state.loopLine));

    ui.captionStrip.classList.toggle('sr-caption-open', state.captionForceOpen || !state.hasDomHighlight);
    ui.captionToggleBtn.classList.toggle('sr-btn-active', state.captionForceOpen || !state.hasDomHighlight);

    if (state.savedCurrentSession) {
      ui.saveBtn.textContent = '✓ Saved';
      ui.saveBtn.classList.add('sr-btn-saved');
    } else {
      ui.saveBtn.textContent = '☆ Save';
      ui.saveBtn.classList.remove('sr-btn-saved');
    }

    if (state.isFinished) {
      ui.statusPill.textContent = 'Done';
      ui.statusPill.classList.add('sr-show');
    } else if (state.isPaused) {
      ui.statusPill.textContent = 'Paused';
      ui.statusPill.classList.add('sr-show');
    } else if (!state.isInGap) {
      ui.statusPill.classList.remove('sr-show');
    }
  }

  // =========================================================================
  // Event Listeners (Mouse Highlight, Click-to-Jump, Keyboard, Extension Msg)
  // =========================================================================
  function evaluateSelectionAfterGesture(isMouseGesture) {
    const sel = window.getSelection();
    let selectedText = '';
    let insideEditable = false;

    if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
      const range = sel.getRangeAt(0);
      if (isOwnUI(range.commonAncestorContainer)) return;
      selectedText = sel.toString().trim();
      insideEditable = isEditableElement(
        range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
          ? range.commonAncestorContainer
          : range.commonAncestorContainer.parentElement
      );
    } else if (document.activeElement && (document.activeElement.tagName === 'TEXTAREA' || document.activeElement.tagName === 'INPUT')) {
      try {
        const s = document.activeElement.selectionStart;
        const e = document.activeElement.selectionEnd;
        if (typeof s === 'number' && typeof e === 'number' && e > s) {
          selectedText = document.activeElement.value.slice(s, e).trim();
          insideEditable = true;
        }
      } catch (_e) {
        // Ignore
      }
    }

    if (selectedText.length < 2) {
      hideTriggerButton();
      return;
    }

    if (isMouseGesture && state.settings.autoPlayOnHighlight && !insideEditable) {
      startReading();
    } else {
      showTriggerButtonNearSelection();
    }
  }

  document.addEventListener('mouseup', (e) => {
    if (e.button !== 0) return; // Primary button only
    if (isOwnUI(e.target)) return;

    clearTimeout(state.selectionDebounceTimer);
    state.selectionDebounceTimer = setTimeout(() => {
      evaluateSelectionAfterGesture(true);
    }, 25);
  });

  document.addEventListener('mousedown', (e) => {
    if (isOwnUI(e.target)) return;
    hideTriggerButton();
  });

  // Allow clicking any highlighted sentence on the page during playback to jump straight to it
  document.addEventListener('click', (e) => {
    if (!state.active || isOwnUI(e.target)) return;
    const sentSpan = e.target.closest && e.target.closest('.sr-sent[data-sr-sent]');
    if (!sentSpan) return;
    // Only jump if user didn't drag-select new text
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim().length >= 2) return;
    const idx = parseInt(sentSpan.dataset.srSent, 10);
    if (!Number.isNaN(idx) && idx >= 0 && idx < state.sentences.length) {
      e.preventDefault();
      speakSentence(idx);
    }
  });

  window.addEventListener('scroll', () => {
    if (triggerBtn && triggerBtn.classList.contains('sr-visible')) {
      hideTriggerButton();
    }
  }, { passive: true });

  window.addEventListener('resize', () => {
    if (triggerBtn && triggerBtn.classList.contains('sr-visible')) {
      hideTriggerButton();
    }
  }, { passive: true });

  // Keyboard shortcuts: Alt+R always; Space/Esc/Arrows/L during active playback
  document.addEventListener('keydown', (e) => {
    // Alt + R trigger
    if (e.altKey && !e.ctrlKey && !e.metaKey && (e.code === 'KeyR' || e.key === 'r' || e.key === 'R')) {
      e.preventDefault();
      startReading();
      return;
    }

    if (!state.active) return;

    // Escape always stops & closes
    if (e.key === 'Escape') {
      e.preventDefault();
      stopAndClose();
      return;
    }

    const activeEl = document.activeElement;
    const inPageTextInput =
      activeEl &&
      !isOwnUI(activeEl) &&
      (activeEl.isContentEditable ||
        activeEl.tagName === 'INPUT' ||
        activeEl.tagName === 'TEXTAREA' ||
        activeEl.tagName === 'SELECT');

    if (inPageTextInput) return;

    // If user is interacting with our own <select> dropdown, let arrows navigate the dropdown
    const inOwnSelect = activeEl && isOwnUI(activeEl) && activeEl.tagName === 'SELECT';
    const inOwnRange = activeEl && isOwnUI(activeEl) && activeEl.tagName === 'INPUT' && activeEl.type === 'range';

    if (e.code === 'Space' && !e.ctrlKey && !e.metaKey && !e.altKey && !inOwnSelect) {
      e.preventDefault();
      togglePlayPause();
      return;
    }

    if (e.key === 'ArrowLeft' && !inOwnSelect && !inOwnRange) {
      e.preventDefault();
      goToPreviousLine();
      return;
    }

    if (e.key === 'ArrowRight' && !inOwnSelect && !inOwnRange) {
      e.preventDefault();
      goToNextLine();
      return;
    }

    if ((e.key === 'l' || e.key === 'L') && !e.ctrlKey && !e.metaKey && !e.altKey && !inOwnSelect) {
      e.preventDefault();
      toggleLoopLine();
    }
  }, true);

  // Stop speech cleanly if user navigates away
  window.addEventListener('beforeunload', () => {
    if (state.active && window.speechSynthesis) {
      try {
        window.speechSynthesis.cancel();
      } catch (_e) {
        // Ignore
      }
    }
  });

  // Listen to background service worker messages (Context Menu & Alt+R command)
  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || !msg.type) return;
      if (msg.type === 'SR_READ_SELECTION') {
        startReading(msg.fallbackText || '');
        sendResponse({ ok: true });
      }
    });
  }

  // Initialize settings on load
  loadSettings();
})();
