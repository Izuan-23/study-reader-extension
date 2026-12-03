(() => {
  'use strict';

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
      for (const k of keys) {
        try {
          const raw = window.localStorage.getItem('sr_' + k);
          if (raw !== null) out[k] = JSON.parse(raw);
        } catch (_e) {
          // Ignore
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
          // Ignore
        }
      }
    }
  };

  // DOM refs
  const autoPlayToggle = document.getElementById('autoPlayToggle');
  const defaultSpeed = document.getElementById('defaultSpeed');
  const defaultPause = document.getElementById('defaultPause');
  const defaultPauseVal = document.getElementById('defaultPauseVal');
  const defaultVoice = document.getElementById('defaultVoice');
  const geminiApiKeyInput = document.getElementById('geminiApiKey');
  const saveKeyBtn = document.getElementById('saveKeyBtn');
  const testVoiceBtn = document.getElementById('testVoiceBtn');
  const aiVoiceBadge = document.getElementById('aiVoiceBadge');
  const aiKeyStatus = document.getElementById('aiKeyStatus');
  const deckCount = document.getElementById('deckCount');
  const clearAllBtn = document.getElementById('clearAllBtn');
  const searchWrap = document.getElementById('searchWrap');
  const deckSearch = document.getElementById('deckSearch');
  const deckList = document.getElementById('deckList');
  const emptyState = document.getElementById('emptyState');

  // State
  let settings = { ...DEFAULT_SETTINGS };
  let studyDeck = [];
  let voices = [];
  let filterQuery = '';

  // Popup inline playback state
  const playback = {
    activeId: null,
    isPlaying: false,
    isPaused: false,
    sentences: [],
    currentLine: 0,
    token: 0,
    gapTimer: null,
    activeAudio: null
  };

  // =========================================================================
  // Sentence & Word Splitting (for popup card replay highlighting)
  // =========================================================================
  function splitTextForReplay(text) {
    const sentences = [];
    const lines = text.split(/\r?\n+/);
    for (const line of lines) {
      if (!line.trim()) continue;
      const segs = [];
      if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
        try {
          const seg = new Intl.Segmenter(undefined, { granularity: 'sentence' });
          for (const s of seg.segment(line)) {
            const t = s.segment.trim();
            if (t) segs.push(t);
          }
        } catch (_e) {
          // fallback below
        }
      }
      if (!segs.length) {
        const matches = line.match(/[^.!?。！？]+(?:[.!?。！？]+["'”’)\]]*|$)/g) || [line];
        matches.forEach((m) => {
          const t = m.trim();
          if (t) segs.push(t);
        });
      }
      for (const sText of segs) {
        const words = [];
        const re = /[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/gu;
        let m;
        while ((m = re.exec(sText)) !== null) {
          words.push({
            index: words.length,
            text: m[0],
            start: m.index,
            end: m.index + m[0].length
          });
        }
        sentences.push({ text: sText, words });
      }
    }
    return sentences;
  }

  function findWordIdx(words, charIndex) {
    for (let i = 0; i < words.length; i++) {
      if (charIndex >= words[i].start && charIndex < words[i].end) return i;
    }
    for (let i = 0; i < words.length; i++) {
      if (words[i].start >= charIndex) return i;
    }
    return words.length - 1;
  }

  // =========================================================================
  // Voices (Prioritizing Natural / Neural / Google Voices)
  // =========================================================================
  function isNaturalVoice(v) {
    return /\b(natural|neural|online|wavenet|studio|enhanced|premium|siri)\b/i.test((v && v.name) || '');
  }

  function isGoogleVoice(v) {
    return /\bgoogle\b/i.test((v && v.name) || '');
  }

  function scoreVoice(v) {
    if (!v) return -999;
    let score = 0;
    const name = v.name || '';
    const lang = (v.lang || '').toLowerCase();
    const target = (navigator.language || 'en-US').toLowerCase();
    const targetBase = target.split('-')[0];

    if (isNaturalVoice(v)) score += 120;
    else if (isGoogleVoice(v)) score += 80;
    else if (v.localService === false) score += 50;
    else score += 10;

    if (/\b(david|zira|mark|heera|ravi)\b/i.test(name) && !isNaturalVoice(v)) {
      score -= 15;
    }

    if (lang === target) score += 35;
    else if (lang.startsWith(targetBase + '-') || lang === targetBase) score += 20;

    if (v.default) score += 2;
    return score;
  }

  function getSelectedVoice() {
    if (!voices.length) return null;
    if (settings.voiceURI) {
      const exact = voices.find((v) => v.voiceURI === settings.voiceURI);
      if (exact) return exact;
    }
    return voices[0] || null;
  }

  function populateVoices() {
    if (!window.speechSynthesis) return;
    const raw = window.speechSynthesis.getVoices() || [];
    voices = [...raw].sort((a, b) => {
      const diff = scoreVoice(b) - scoreVoice(a);
      if (diff !== 0) return diff;
      return (a.name || '').localeCompare(b.name || '');
    });
    defaultVoice.textContent = '';

    const hasGeminiKey = Boolean((settings.geminiApiKey || '').trim());
    if (hasGeminiKey) {
      const gemGroup = document.createElement('optgroup');
      gemGroup.label = 'Gemini AI Voices (Free Tier)';
      GEMINI_VOICES.forEach((gv) => {
        const opt = document.createElement('option');
        opt.value = `gemini:${gv.id}`;
        opt.textContent = `✦ ${gv.label}`;
        gemGroup.appendChild(opt);
      });
      defaultVoice.appendChild(gemGroup);
    }

    const browserGroup = document.createElement('optgroup');
    browserGroup.label = 'Browser Voices (Offline)';

    const defOpt = document.createElement('option');
    defOpt.value = hasGeminiKey ? '__browser_auto__' : '';
    defOpt.textContent = voices[0]
      ? `Auto (Best Natural: ${voices[0].name.replace(/\s*Online\s*\(Natural\)/i, '').replace(/^Microsoft\s+/i, '')})`
      : 'Auto (Best Natural Voice)';
    browserGroup.appendChild(defOpt);

    voices.forEach((v) => {
      const opt = document.createElement('option');
      opt.value = v.voiceURI;
      const badge = isNaturalVoice(v) || isGoogleVoice(v) ? '★ ' : '';
      const cleanName = v.name
        .replace(/\s*Online\s*\(Natural\)/i, ' (Natural)')
        .replace(/^Microsoft\s+/i, '');
      opt.textContent = `${badge}${cleanName} (${v.lang})`;
      browserGroup.appendChild(opt);
    });
    defaultVoice.appendChild(browserGroup);

    if (settings.voiceURI && settings.voiceURI.startsWith('gemini:') && hasGeminiKey) {
      defaultVoice.value = settings.voiceURI;
    } else if (!settings.voiceURI && hasGeminiKey) {
      defaultVoice.value = `gemini:${settings.geminiVoice || 'Kore'}`;
    } else if (settings.voiceURI && voices.some((v) => v.voiceURI === settings.voiceURI)) {
      defaultVoice.value = settings.voiceURI;
    } else {
      defaultVoice.value = hasGeminiKey ? `gemini:${settings.geminiVoice || 'Kore'}` : '';
    }
  }

  if (window.speechSynthesis) {
    populateVoices();
    window.speechSynthesis.addEventListener('voiceschanged', populateVoices);
  }

  // =========================================================================
  // Settings Persistence
  // =========================================================================
  function syncSettingsUI() {
    autoPlayToggle.checked = Boolean(settings.autoPlayOnHighlight);
    defaultSpeed.value = String(settings.rate || 1);
    const gap = Number(settings.pauseBetweenLines) || 0;
    defaultPause.value = String(gap);
    defaultPauseVal.textContent = `${gap.toFixed(1)}s`;

    const hasKey = Boolean((settings.geminiApiKey || '').trim());
    if (geminiApiKeyInput) {
      geminiApiKeyInput.value = settings.geminiApiKey || '';
    }
    if (aiVoiceBadge) {
      aiVoiceBadge.textContent = hasKey ? 'Active' : 'Optional';
      aiVoiceBadge.classList.toggle('is-active', hasKey);
    }
    if (aiKeyStatus) {
      aiKeyStatus.textContent = hasKey
        ? 'Gemini 3.8 Flash TTS enabled (free tier).'
        : '';
    }

    populateVoices();
  }

  async function saveSettings(patch) {
    settings = { ...settings, ...patch };
    await Storage.set({ settings });
  }

  autoPlayToggle.addEventListener('change', () => {
    saveSettings({ autoPlayOnHighlight: autoPlayToggle.checked });
  });

  defaultSpeed.addEventListener('change', () => {
    saveSettings({ rate: parseFloat(defaultSpeed.value) || 1.0 });
  });

  defaultPause.addEventListener('input', () => {
    const val = parseFloat(defaultPause.value) || 0;
    defaultPauseVal.textContent = `${val.toFixed(1)}s`;
    saveSettings({ pauseBetweenLines: val });
  });

  defaultVoice.addEventListener('change', () => {
    const val = defaultVoice.value || '';
    if (val.startsWith('gemini:')) {
      saveSettings({ voiceURI: val, geminiVoice: val.slice('gemini:'.length) || 'Kore' });
    } else {
      saveSettings({ voiceURI: val });
    }
  });

  if (saveKeyBtn && geminiApiKeyInput) {
    saveKeyBtn.addEventListener('click', async () => {
      const key = geminiApiKeyInput.value.trim();
      const patch = { geminiApiKey: key };
      if (key && (!settings.voiceURI || settings.voiceURI === '__browser_auto__')) {
        patch.voiceURI = `gemini:${settings.geminiVoice || 'Kore'}`;
      } else if (!key && settings.voiceURI && settings.voiceURI.startsWith('gemini:')) {
        patch.voiceURI = '';
      }
      await saveSettings(patch);
      syncSettingsUI();
      if (aiKeyStatus) {
        aiKeyStatus.textContent = key
          ? 'Saved! Refresh open webpage tabs to use Gemini AI voices.'
          : 'API key cleared. Using free browser voices.';
      }
    });
  }

  function getSelectedGeminiVoice() {
    const key = (settings.geminiApiKey || '').trim();
    if (!key) return null;
    if (settings.voiceURI && settings.voiceURI.startsWith('gemini:')) {
      return settings.voiceURI.slice('gemini:'.length) || 'Kore';
    }
    if (!settings.voiceURI) {
      return settings.geminiVoice || 'Kore';
    }
    return null;
  }

  function requestGeminiAudio(apiKey, text, voice) {
    return new Promise((resolve, reject) => {
      if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) {
        reject(new Error('Extension runtime unavailable'));
        return;
      }
      chrome.runtime.sendMessage(
        { type: 'SR_GEMINI_TTS', apiKey, text, voice },
        (resp) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          if (!resp || !resp.ok || !resp.base64) {
            reject(new Error((resp && resp.error) || 'Gemini TTS failed'));
            return;
          }
          const bin = atob(resp.base64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          const blob = new Blob([bytes], { type: resp.mimeType || 'audio/wav' });
          resolve(URL.createObjectURL(blob));
        }
      );
    });
  }

  if (testVoiceBtn) {
    testVoiceBtn.addEventListener('click', async () => {
      const key = (geminiApiKeyInput && geminiApiKeyInput.value.trim()) || (settings.geminiApiKey || '').trim();
      if (!key) {
        if (aiKeyStatus) aiKeyStatus.textContent = 'Paste your free AIza... key first.';
        return;
      }
      const voice = getSelectedGeminiVoice() || settings.geminiVoice || 'Kore';
      testVoiceBtn.disabled = true;
      testVoiceBtn.textContent = '…';
      if (aiKeyStatus) aiKeyStatus.textContent = `Testing ${voice}…`;
      try {
        const blobUrl = await requestGeminiAudio(key, 'Hi! Your free Gemini AI voice is ready for studying.', voice);
        const audio = new Audio(blobUrl);
        audio.playbackRate = settings.rate || 1.0;
        audio.onended = () => URL.revokeObjectURL(blobUrl);
        await audio.play();
        if (aiKeyStatus) aiKeyStatus.textContent = `Playing ${voice} (Gemini 3.8 Flash TTS)!`;
      } catch (err) {
        if (aiKeyStatus) aiKeyStatus.textContent = `Error: ${err.message}`;
      } finally {
        testVoiceBtn.disabled = false;
        testVoiceBtn.textContent = 'Test';
      }
    });
  }

  // =========================================================================
  // Study Deck Replay Engine
  // =========================================================================
  function stopReplayAudio() {
    if (playback.activeAudio) {
      try {
        playback.activeAudio.onended = null;
        playback.activeAudio.onerror = null;
        playback.activeAudio.ontimeupdate = null;
        playback.activeAudio.pause();
        if (playback.activeAudio.src) URL.revokeObjectURL(playback.activeAudio.src);
      } catch (_e) {
        // Ignore
      }
      playback.activeAudio = null;
    }
  }

  function stopReplay(reRender = true) {
    playback.token += 1;
    clearTimeout(playback.gapTimer);
    playback.gapTimer = null;
    stopReplayAudio();
    if (window.speechSynthesis) {
      try {
        window.speechSynthesis.cancel();
      } catch (_e) {
        // Ignore
      }
    }
    playback.activeId = null;
    playback.isPlaying = false;
    playback.isPaused = false;
    playback.sentences = [];
    playback.currentLine = 0;
    if (reRender) renderDeck();
  }

  function highlightCardWord(snippetId, sIdx, wIdx) {
    const card = deckList.querySelector(`.snippet-card[data-id="${CSS.escape(snippetId)}"]`);
    if (!card) return;

    card.querySelectorAll('.snippet-sent-active').forEach((el) => el.classList.remove('snippet-sent-active'));
    card.querySelectorAll('.snippet-word-active').forEach((el) => el.classList.remove('snippet-word-active'));

    const sentEl = card.querySelector(`[data-s="${sIdx}"]`);
    if (sentEl) {
      sentEl.classList.add('snippet-sent-active');
      sentEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    if (wIdx >= 0) {
      const wordEl = card.querySelector(`[data-sw="${sIdx}-${wIdx}"]`);
      if (wordEl) wordEl.classList.add('snippet-word-active');
    }
  }

  function speakPopupLine(snippetId, sIdx) {
    const token = ++playback.token;
    clearTimeout(playback.gapTimer);
    stopReplayAudio();
    if (window.speechSynthesis) window.speechSynthesis.cancel();

    const sent = playback.sentences[sIdx];
    if (!sent) {
      stopReplay(true);
      return;
    }

    playback.currentLine = sIdx;
    playback.isPlaying = true;
    playback.isPaused = false;

    highlightCardWord(snippetId, sIdx, sent.words.length ? 0 : -1);

    const advanceLine = () => {
      if (token !== playback.token) return;
      if (sIdx < playback.sentences.length - 1) {
        const gapMs = Math.round((Number(settings.pauseBetweenLines) || 0) * 1000);
        if (gapMs > 0) {
          playback.gapTimer = setTimeout(() => {
            if (token === playback.token && !playback.isPaused) {
              speakPopupLine(snippetId, sIdx + 1);
            }
          }, gapMs);
        } else {
          speakPopupLine(snippetId, sIdx + 1);
        }
      } else {
        stopReplay(true);
      }
    };

    const geminiVoice = getSelectedGeminiVoice();
    if (geminiVoice && (settings.geminiApiKey || '').trim()) {
      requestGeminiAudio(settings.geminiApiKey.trim(), sent.text, geminiVoice)
        .then((blobUrl) => {
          if (token !== playback.token) {
            URL.revokeObjectURL(blobUrl);
            return;
          }
          const audio = new Audio(blobUrl);
          audio.playbackRate = settings.rate || 1.0;
          playback.activeAudio = audio;
          audio.ontimeupdate = () => {
            if (token !== playback.token || playback.isPaused || !audio.duration || !sent.words.length) return;
            const wIdx = Math.min(
              sent.words.length - 1,
              Math.floor((audio.currentTime / audio.duration) * sent.words.length)
            );
            highlightCardWord(snippetId, sIdx, wIdx);
          };
          audio.onended = () => {
            stopReplayAudio();
            advanceLine();
          };
          audio.onerror = () => {
            stopReplayAudio();
            stopReplay(true);
          };
          if (!playback.isPaused) audio.play().catch(() => stopReplay(true));
        })
        .catch(() => {
          if (token === playback.token) stopReplay(true);
        });
      return;
    }

    if (!window.speechSynthesis || typeof SpeechSynthesisUtterance === 'undefined') {
      return;
    }

    const utt = new SpeechSynthesisUtterance(sent.text);
    utt.rate = settings.rate || 1.0;
    const chosenVoice = getSelectedVoice();
    if (chosenVoice) {
      utt.voice = chosenVoice;
      utt.lang = chosenVoice.lang;
    }

    utt.onboundary = (e) => {
      if (token !== playback.token || playback.isPaused) return;
      if (e.name === 'word' || typeof e.charIndex === 'number') {
        const wIdx = findWordIdx(sent.words, e.charIndex);
        highlightCardWord(snippetId, sIdx, wIdx);
      }
    };

    utt.onend = advanceLine;

    utt.onerror = (e) => {
      if (token !== playback.token) return;
      if (e && (e.error === 'interrupted' || e.error === 'canceled')) return;
      stopReplay(true);
    };

    window.speechSynthesis.speak(utt);
  }

  function toggleSnippetPlayback(item) {
    if (playback.activeId === item.id) {
      if (playback.isPlaying) {
        playback.isPlaying = false;
        playback.isPaused = true;
        clearTimeout(playback.gapTimer);
        if (playback.activeAudio) {
          playback.activeAudio.pause();
        } else if (window.speechSynthesis && window.speechSynthesis.speaking) {
          window.speechSynthesis.pause();
        }
        renderDeck();
        return;
      }
      if (playback.isPaused) {
        playback.isPlaying = true;
        playback.isPaused = false;
        if (playback.activeAudio) {
          playback.activeAudio.play().catch(() => {});
        } else if (window.speechSynthesis && window.speechSynthesis.paused) {
          window.speechSynthesis.resume();
        } else {
          speakPopupLine(item.id, playback.currentLine);
        }
        renderDeck();
        return;
      }
    }

    stopReplay(false);
    playback.activeId = item.id;
    playback.sentences = splitTextForReplay(item.text);
    playback.currentLine = 0;
    renderDeck();
    speakPopupLine(item.id, 0);
  }

  // =========================================================================
  // Deck Rendering & Actions
  // =========================================================================
  function formatDate(ts) {
    if (!ts) return '';
    try {
      return new Intl.DateTimeFormat(undefined, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      }).format(new Date(ts));
    } catch (_e) {
      return '';
    }
  }

  function renderHighlightedSnippetText(container, sentences) {
    container.textContent = '';
    sentences.forEach((sent, sIdx) => {
      const sSpan = document.createElement('span');
      sSpan.dataset.s = String(sIdx);
      let cursor = 0;
      for (const w of sent.words) {
        if (w.start > cursor) {
          sSpan.appendChild(document.createTextNode(sent.text.slice(cursor, w.start)));
        }
        const wSpan = document.createElement('span');
        wSpan.dataset.sw = `${sIdx}-${w.index}`;
        wSpan.textContent = sent.text.slice(w.start, w.end);
        sSpan.appendChild(wSpan);
        cursor = w.end;
      }
      if (cursor < sent.text.length) {
        sSpan.appendChild(document.createTextNode(sent.text.slice(cursor)));
      }
      container.appendChild(sSpan);
      if (sIdx < sentences.length - 1) {
        container.appendChild(document.createTextNode(' '));
      }
    });
  }

  function renderDeck() {
    deckCount.textContent = String(studyDeck.length);
    clearAllBtn.hidden = studyDeck.length === 0;
    searchWrap.hidden = studyDeck.length < 2;

    const q = filterQuery.trim().toLowerCase();
    const visibleItems = q
      ? studyDeck.filter(
          (item) =>
            (item.text && item.text.toLowerCase().includes(q)) ||
            (item.title && item.title.toLowerCase().includes(q))
        )
      : studyDeck;

    deckList.textContent = '';
    emptyState.hidden = studyDeck.length > 0;

    if (studyDeck.length > 0 && visibleItems.length === 0) {
      const noMatch = document.createElement('p');
      noMatch.className = 'empty-desc';
      noMatch.style.textAlign = 'center';
      noMatch.style.padding = '12px';
      noMatch.textContent = 'No saved snippets match your search.';
      deckList.appendChild(noMatch);
      return;
    }

    for (const item of visibleItems) {
      const isThisActive = playback.activeId === item.id;
      const card = document.createElement('article');
      card.className = 'snippet-card' + (isThisActive ? ' is-playing' : '');
      card.dataset.id = item.id;

      // Meta row
      const meta = document.createElement('div');
      meta.className = 'snippet-meta';

      const sourceLink = document.createElement('a');
      sourceLink.className = 'snippet-source';
      sourceLink.textContent = item.title || 'Saved Snippet';
      if (item.url && /^https?:\/\//i.test(item.url)) {
        sourceLink.href = item.url;
        sourceLink.target = '_blank';
        sourceLink.rel = 'noopener noreferrer';
      } else {
        sourceLink.removeAttribute('href');
      }

      const timeEl = document.createElement('span');
      timeEl.textContent = formatDate(item.createdAt);

      meta.appendChild(sourceLink);
      meta.appendChild(timeEl);

      // Text body
      const textEl = document.createElement('div');
      textEl.className = 'snippet-text';
      if (isThisActive && playback.sentences.length) {
        renderHighlightedSnippetText(textEl, playback.sentences);
      } else {
        textEl.textContent = item.text;
      }

      // Action buttons
      const actions = document.createElement('div');
      actions.className = 'snippet-actions';

      const playBtn = document.createElement('button');
      playBtn.type = 'button';
      playBtn.className = 'action-btn action-btn-play';
      playBtn.textContent = isThisActive && playback.isPlaying ? '⏸ Pause' : '▶ Listen';
      playBtn.addEventListener('click', () => toggleSnippetPlayback(item));
      actions.appendChild(playBtn);

      if (isThisActive) {
        const stopBtn = document.createElement('button');
        stopBtn.type = 'button';
        stopBtn.className = 'action-btn';
        stopBtn.textContent = '■ Stop';
        stopBtn.addEventListener('click', () => stopReplay(true));
        actions.appendChild(stopBtn);
      }

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'action-btn';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(item.text);
          copyBtn.textContent = '✓ Copied';
          setTimeout(() => {
            copyBtn.textContent = 'Copy';
          }, 1400);
        } catch (_e) {
          // Ignore clipboard denial
        }
      });
      actions.appendChild(copyBtn);

      const deleteBtn = document.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.className = 'action-btn action-btn-delete';
      deleteBtn.textContent = 'Delete';
      deleteBtn.addEventListener('click', async () => {
        if (playback.activeId === item.id) stopReplay(false);
        studyDeck = studyDeck.filter((s) => s.id !== item.id);
        await Storage.set({ studyDeck });
        renderDeck();
      });
      actions.appendChild(deleteBtn);

      card.appendChild(meta);
      card.appendChild(textEl);
      card.appendChild(actions);
      deckList.appendChild(card);
    }
  }

  deckSearch.addEventListener('input', () => {
    filterQuery = deckSearch.value;
    renderDeck();
  });

  clearAllBtn.addEventListener('click', async () => {
    stopReplay(false);
    studyDeck = [];
    await Storage.set({ studyDeck });
    renderDeck();
  });

  window.addEventListener('unload', () => {
    if (window.speechSynthesis) {
      try {
        window.speechSynthesis.cancel();
      } catch (_e) {
        // Ignore
      }
    }
  });

  // =========================================================================
  // Init
  // =========================================================================
  async function init() {
    const res = await Storage.get(['settings', 'studyDeck']);
    if (res && res.settings) {
      settings = { ...DEFAULT_SETTINGS, ...res.settings };
    }
    if (res && Array.isArray(res.studyDeck)) {
      studyDeck = res.studyDeck;
    }
    syncSettingsUI();
    renderDeck();
  }

  init();
})();
