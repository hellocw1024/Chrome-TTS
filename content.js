/**
 * [INPUT]: 依赖 TTSSettings、TTSTextEngine、TTSDomUtils、TTSExtractor、TTSAdapters、TTSOverlay、TTSUi 与 chrome.runtime
 * [OUTPUT]: 协调网页朗读状态机（系统/AI 双引擎、可靠断点暂停、点选/划词/快捷键、SPA 切页与断点续听）及消息路由
 * [POS]: content scripts 薄编排入口，零 DOM 样式细节、零站点特化硬编码
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

(function () {
  'use strict';

  if (window.__ttsReaderInjected) return;
  window.__ttsReaderInjected = true;

  const Settings = window.TTSSettings;
  const TextEngine = window.TTSTextEngine;
  const Dom = window.TTSDomUtils;
  const Extractor = window.TTSExtractor;
  const Adapters = window.TTSAdapters;
  const Overlay = window.TTSOverlay;
  const UI = window.TTSUi;

  let settings = Settings ? { ...Settings.DEFAULT_SETTINGS } : {};
  let state = 'idle'; // 'idle' | 'playing' | 'paused'
  let activeSessionId = 0;
  let activeEngineInSentence = 'native';
  let currentUtterance = null;
  let sentenceIndex = 0;
  let sentences = [];
  let currentReadingSource = 'article';
  let readingStartUrl = '';

  let pauseAfterIndices = new Set();
  let pauseBannerMessage = '📌 贴文正文已朗读完毕';
  let awaitingContinueConfirm = false;

  let activeSpokenIndex = 0;
  let pausedSpokenOffset = 0;
  let activeSentenceIndex = -1;
  let activeAnchorIndex = 0;
  let activeWordStart = 0;
  let activeWordLength = 1;
  let currentDarkMode = false;

  let lastContextPoint = null;
  let pickModeActive = false;
  let hoveredPickEl = null;

  let layoutRafId = null;
  let fallbackRafId = null;
  let startSafeguardTimer = null;
  let nativeWatchdogTimer = null;
  let rateSliderDebounce = null;
  let selectionBubbleTimer = null;
  let spaWatcherTimer = null;
  let fabCheckTimer = null;
  let trackerListenersAttached = false;

  let estimatedMsPerUnit = 220;
  let utteranceTiming = null;

  // ========== 通信与配置同步 ==========

  function safeSendRuntimeMessage(payload) {
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(payload, (resp) => {
          if (chrome.runtime.lastError) {
            resolve(null);
            return;
          }
          resolve(resp || null);
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  function persistSettingPatch(patch) {
    settings = Settings ? Settings.normalizeSettings({ ...settings, ...patch }) : { ...settings, ...patch };
    safeSendRuntimeMessage({ type: 'BG_UPDATE_SETTINGS', patch }).catch(() => {});
  }

  function refreshCopyFab() {
    UI.updateCopyFab(state === 'idle' && !pickModeActive, () => copyAdapterBody(null));
  }

  async function initSettings() {
    if (Settings && typeof Settings.loadSettings === 'function') {
      try {
        settings = await Settings.loadSettings();
      } catch (_) {}
    }
    if (settings.autoResumePrompt) {
      setTimeout(() => checkResumeBookmarkPrompt(), 800);
    }
    refreshCopyFab();
    if (Adapters && Adapters.getActiveAdapter() && !fabCheckTimer) {
      fabCheckTimer = setInterval(refreshCopyFab, 1200);
    }
  }

  // ========== 站点适配器正文复制 ==========

  async function copyAdapterBody(point = null) {
    const adapter = Adapters && Adapters.getActiveAdapter();
    const label = (adapter && adapter.label) || '贴文正文';
    const text = Adapters ? Adapters.extractCopyText(point) : '';
    if (!text) {
      UI.showNotice(`未检测到可复制的 ${label}`);
      return { ok: false, error: `未检测到可复制的 ${label}` };
    }
    const ok = await Dom.copyTextToClipboard(text);
    if (ok) {
      UI.showNotice(`✅ 已复制 ${label}（${text.length} 字）`);
      return { ok: true, length: text.length, preview: text.slice(0, 60) };
    }
    UI.showNotice('复制失败，请检查页面剪贴板权限');
    return { ok: false, error: '剪贴板写入失败' };
  }

  // ========== 语音选择（自动中英切音） ==========

  function getVoices() {
    try { return speechSynthesis.getVoices() || []; } catch (_) { return []; }
  }

  function pickVoiceByPriority(voices, langPrefix, priority) {
    const filtered = voices.filter(v => (v.lang || '').toLowerCase().startsWith(langPrefix));
    if (filtered.length === 0) return null;
    for (const test of priority) {
      const hit = filtered.find(test);
      if (hit) return hit;
    }
    return filtered[0];
  }

  function getSelectedVoiceForLang(lang) {
    const voices = getVoices();
    const preferred = settings.selectedVoice;

    if (settings.autoDetectLanguage && lang === 'en') {
      if (preferred && preferred !== 'auto') {
        const chosen = voices.find(v => v.name === preferred);
        if (chosen && (chosen.lang || '').toLowerCase().startsWith('en')) return chosen;
      }
      const bestEn = pickVoiceByPriority(voices, 'en', [
        v => /enhanced|premium|neural|natural/i.test(v.name),
        v => Settings && Settings.MICROSOFT_EN_VOICE_RE ? Settings.MICROSOFT_EN_VOICE_RE.test(v.name) : false,
        v => /siri/i.test(v.name),
        v => /samantha|daniel|alex|google us english|jenny|aria/i.test(v.name),
        v => /en-us/i.test(v.lang)
      ]);
      if (bestEn) return bestEn;
    }

    if (preferred && preferred !== 'auto') {
      const found = voices.find(v => v.name === preferred);
      if (found) return found;
    }

    return pickVoiceByPriority(voices, 'zh', [
      v => /enhanced|premium|neural|natural/i.test(v.name),
      v => Settings && Settings.MICROSOFT_ZH_VOICE_RE ? Settings.MICROSOFT_ZH_VOICE_RE.test(v.name) : false,
      v => /siri/i.test(v.name),
      v => /tingting|meijia|sin-ji/i.test(v.name),
      v => /cn|hans/i.test(v.lang)
    ]) || voices[0] || null;
  }

  // ========== UI 刷新与高亮映射 ==========

  function refreshCapsule() {
    if (state === 'idle' || sentences.length === 0) {
      UI.removeCapsule();
      refreshCopyFab();
      return;
    }
    const idx = Math.max(0, Math.min(sentences.length - 1, sentenceIndex));
    const remSec = TextEngine.estimateRemainingSeconds(sentences, idx, settings.rate, estimatedMsPerUnit);
    const effectiveEngine = activeEngineInSentence || settings.engine || 'native';
    UI.updateCapsule({
      state,
      index: idx,
      total: sentences.length,
      currentText: (sentences[idx] && sentences[idx].text) || '',
      lang: (sentences[idx] && sentences[idx].lang) || 'zh',
      remainingText: TextEngine.formatDuration(remSec),
      rate: settings.rate,
      engine: effectiveEngine,
      isAi: Settings.isOffscreenEngine(effectiveEngine),
      spotlightMode: settings.spotlightMode,
      isDark: currentDarkMode,
      awaitingContinueConfirm,
      pauseBannerMessage
    });
  }

  function renderOverlay({ allowAutoScroll = false, forceAutoScroll = false } = {}) {
    if (state === 'idle' || activeSentenceIndex < 0 || !sentences[activeSentenceIndex]) {
      Overlay.destroy();
      detachTrackerListeners();
      return;
    }
    attachTrackerListeners();
    const res = Overlay.render({
      sentence: sentences[activeSentenceIndex],
      activeWordStart,
      activeWordLength,
      activeAnchorIndex,
      isPaused: state === 'paused',
      spotlightMode: settings.spotlightMode,
      allowAutoScroll,
      forceAutoScroll
    });
    currentDarkMode = Boolean(res && res.isDark);
    refreshCapsule();
  }

  function trimWhitespaceSpan(text, start, length) {
    let s = Math.max(0, start);
    let e = Math.min(text.length, s + Math.max(0, length));
    while (s < e && /\s/.test(text[s])) s++;
    while (e > s && /\s/.test(text[e - 1])) e--;
    return { start: s, length: Math.max(0, e - s) };
  }

  function resolveDisplayWordSpan(sentence, displayIndex, explicitDisplayLen = 0) {
    const text = sentence.text;
    const len = text.length;
    if (len === 0) return { start: 0, length: 0 };

    let idx = Math.max(0, Math.min(len - 1, displayIndex));
    if (explicitDisplayLen > 0) {
      const trimmed = trimWhitespaceSpan(text, idx, explicitDisplayLen);
      if (trimmed.length > 0) return trimmed;
    }

    while (idx + 1 < len && /\s/.test(text[idx])) idx++;
    if (/\s/.test(text[idx])) {
      while (idx > 0 && /\s/.test(text[idx])) idx--;
    }

    if (sentence.segments && sentence.segments.length > 0) {
      for (const seg of sentence.segments) {
        if (idx >= seg.start && idx < seg.end) {
          const trimmed = trimWhitespaceSpan(text, seg.start, seg.end - seg.start);
          if (trimmed.length > 0) return trimmed;
        }
      }
    }

    if (/[A-Za-z0-9]/.test(text[idx])) {
      let s = idx;
      let e = idx + 1;
      while (s > 0 && /[A-Za-z0-9'-]/.test(text[s - 1])) s--;
      while (e < len && /[A-Za-z0-9'-]/.test(text[e])) e++;
      return { start: s, length: e - s };
    }
    return { start: idx, length: 1 };
  }

  function updateHighlightFromSpokenPos(sentence, spokenIdx, spokenLen = 0, opts = {}) {
    activeSpokenIndex = Math.max(0, Math.min(Math.max(0, sentence.spokenText.length - 1), spokenIdx));
    const mapped = TextEngine.mapSpokenRangeToDisplay(sentence, activeSpokenIndex, spokenLen);
    const wordSpan = resolveDisplayWordSpan(sentence, mapped.start, spokenLen > 0 ? mapped.length : 0);

    activeAnchorIndex = wordSpan.start;
    activeWordStart = wordSpan.start;
    activeWordLength = wordSpan.length;

    renderOverlay({
      allowAutoScroll: opts.allowAutoScroll !== false,
      forceAutoScroll: Boolean(opts.forceAutoScroll)
    });
  }

  // ========== 语速双向热更新 ==========

  function setRateLive(nextRate, debounceNative = false) {
    const clamped = Settings.clampRate(nextRate);
    if (Math.abs(clamped - settings.rate) < 0.005) return;

    if (debounceNative && activeEngineInSentence === 'native' && state === 'playing') {
      settings = Settings.normalizeSettings({ ...settings, rate: clamped });
      refreshCapsule();
      if (rateSliderDebounce) clearTimeout(rateSliderDebounce);
      rateSliderDebounce = setTimeout(() => {
        rateSliderDebounce = null;
        persistSettingPatch({ rate: settings.rate });
        speakSentence(sentenceIndex, activeSpokenIndex);
      }, 120);
      return;
    }

    if (rateSliderDebounce) {
      clearTimeout(rateSliderDebounce);
      rateSliderDebounce = null;
    }
    persistSettingPatch({ rate: clamped });
    applyLiveSettingsChange({ ...settings, rate: clamped });
  }

  function changeRateByStep(direction) {
    setRateLive(Settings.stepRate(settings.rate, direction), false);
  }

  // ========== 断点续听 ==========

  async function saveReadingBookmark(index) {
    if (currentReadingSource !== 'article' || sentences.length < 4) return;
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return;

    const urlKey = TextEngine.normalizePageUrl(window.location.href);
    if (!urlKey) return;

    try {
      const key = Settings.STORAGE_KEYS.BOOKMARKS;
      const stored = await chrome.storage.local.get([key]);
      const bookmarks = stored[key] && typeof stored[key] === 'object' ? stored[key] : {};

      if (index < 0 || index >= sentences.length - 1) {
        delete bookmarks[urlKey];
      } else {
        bookmarks[urlKey] = {
          sentenceIndex: index,
          totalSentences: sentences.length,
          snippet: (sentences[index] && sentences[index].text || '').slice(0, 40),
          updatedAt: Date.now()
        };
        const entries = Object.entries(bookmarks);
        if (entries.length > 100) {
          entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
          await chrome.storage.local.set({ [key]: Object.fromEntries(entries.slice(0, 100)) });
          return;
        }
      }
      await chrome.storage.local.set({ [key]: bookmarks });
    } catch (_) {}
  }

  async function checkResumeBookmarkPrompt() {
    if (state !== 'idle' || !settings.autoResumePrompt) return;
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return;

    const urlKey = TextEngine.normalizePageUrl(window.location.href);
    if (!urlKey) return;

    try {
      const key = Settings.STORAGE_KEYS.BOOKMARKS;
      const stored = await chrome.storage.local.get([key]);
      const bm = stored[key] && stored[key][urlKey];
      if (!bm || !bm.totalSentences || bm.sentenceIndex < 1) return;
      const pct = Math.round((bm.sentenceIndex / bm.totalSentences) * 100);
      if (pct < 3 || pct > 96) return;

      UI.showResumeToast(pct, () => {
        const plan = Adapters && Adapters.getReadingPlan(null, { codeBlockMode: settings.codeBlockMode });
        if (plan) {
          startReading(plan, { source: 'article', isAdapterPlan: true, resumeBookmark: bm });
        } else {
          startReading(Extractor.extractArticleDoc({ codeBlockMode: settings.codeBlockMode }), {
            source: 'article',
            resumeBookmark: bm
          });
        }
      });
    } catch (_) {}
  }

  // ========== 点选起读、划词气泡、Click-to-Seek 与快捷键 ==========

  function clearPickHover() {
    if (hoveredPickEl) {
      hoveredPickEl.classList.remove('__tts-pick-hover');
      hoveredPickEl = null;
    }
  }

  function findHighlightableBlock(target) {
    let cur = target && target.nodeType === Node.ELEMENT_NODE ? target : target && target.parentElement;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (Dom.isOwnUiElement(cur)) return null;
      if (Dom.BLOCK_TAGS.has(cur.tagName) && (cur.innerText || '').trim().length > 0) return cur;
      cur = cur.parentElement;
    }
    return target && target.nodeType === Node.ELEMENT_NODE && !Dom.isOwnUiElement(target) ? target : null;
  }

  function handlePickMouseMove(e) {
    if (!pickModeActive) return;
    const block = findHighlightableBlock(e.target);
    if (block === hoveredPickEl) return;
    clearPickHover();
    if (block) {
      hoveredPickEl = block;
      hoveredPickEl.classList.add('__tts-pick-hover');
    }
  }

  function handlePickClick(e) {
    if (!pickModeActive || (e.target && Dom.isOwnUiElement(e.target))) return;
    e.preventDefault();
    e.stopPropagation();

    const point = Dom.getCaretPoint(e.clientX, e.clientY);
    exitPickMode();

    const plan = Adapters && Adapters.getReadingPlan(point, { codeBlockMode: settings.codeBlockMode });
    if (plan) {
      startReading(plan, { source: 'point', isAdapterPlan: true });
      return;
    }
    const doc = Extractor.extractDocFromPoint(point, { codeBlockMode: settings.codeBlockMode });
    if (doc && doc.text) {
      startReading(doc, { source: 'point' });
    } else {
      UI.showNotice('未在点击位置找到可朗读的文字');
    }
  }

  function handlePickKeyDown(e) {
    if (e.key === 'Escape') exitPickMode();
  }

  function enterPickMode(opts = {}) {
    exitPickMode();
    UI.hideSelectionBubble();
    if (opts.settings) {
      settings = Settings.normalizeSettings({ ...settings, ...opts.settings });
    }
    pickModeActive = true;
    document.body.classList.add('__tts-pick-mode');
    UI.removeCopyFab();
    UI.showPickBanner(() => exitPickMode());

    document.addEventListener('mousemove', handlePickMouseMove, true);
    document.addEventListener('click', handlePickClick, true);
    document.addEventListener('keydown', handlePickKeyDown, true);
  }

  function exitPickMode() {
    if (!pickModeActive) return;
    pickModeActive = false;
    clearPickHover();
    document.body.classList.remove('__tts-pick-mode');
    UI.hidePickBanner();
    document.removeEventListener('mousemove', handlePickMouseMove, true);
    document.removeEventListener('click', handlePickClick, true);
    document.removeEventListener('keydown', handlePickKeyDown, true);
    refreshCopyFab();
  }

  function mapDisplayIndexToSpoken(sentence, displayIdx) {
    if (!sentence || !sentence.spokenToDisplay || sentence.spokenToDisplay.length === 0) {
      return Math.max(0, Math.min((sentence && sentence.spokenText ? sentence.spokenText.length - 1 : 0), displayIdx));
    }
    const map = sentence.spokenToDisplay;
    for (let i = 0; i < map.length; i++) {
      if (map[i] >= displayIdx) return i;
    }
    return Math.max(0, map.length - 1);
  }

  function findSentenceAndOffsetByPoint(point) {
    if (!point || !point.node || sentences.length === 0) return null;
    if (point.node.nodeType === Node.TEXT_NODE) {
      const offset = point.offset || 0;
      for (let i = 0; i < sentences.length; i++) {
        const s = sentences[i];
        if (!s.runs) continue;
        for (const run of s.runs) {
          if (run.node === point.node && offset >= run.nodeStart && offset <= run.nodeEnd) {
            const displayIdx = run.collapsed
              ? run.textStart
              : Math.min(run.textEnd - 1, run.textStart + Math.max(0, offset - run.nodeStart));
            return { sentenceIndex: i, spokenOffset: mapDisplayIndexToSpoken(s, displayIdx) };
          }
        }
      }
      for (let i = 0; i < sentences.length; i++) {
        if (sentences[i].runs && sentences[i].runs.some(r => r.node === point.node)) {
          return { sentenceIndex: i, spokenOffset: 0 };
        }
      }
    }
    if (point.node.nodeType === Node.ELEMENT_NODE) {
      for (let i = 0; i < sentences.length; i++) {
        if (sentences[i].runs && sentences[i].runs.some(r => r.node && point.node.contains(r.node))) {
          return { sentenceIndex: i, spokenOffset: 0 };
        }
      }
    }
    return null;
  }

  function handleClickToSeek(e) {
    if (state === 'idle' || pickModeActive || (e.target && Dom.isOwnUiElement(e.target)) || Dom.isEditableTarget(e.target)) {
      return;
    }
    const isAltClick = e.type === 'click' && e.altKey;
    const isDoubleClick = e.type === 'dblclick' && !(e.target && e.target.closest && e.target.closest('a, button'));
    if (!isAltClick && !isDoubleClick) return;

    const point = Dom.getCaretPoint(e.clientX, e.clientY);
    if (!point) return;

    const hit = findSentenceAndOffsetByPoint(point);
    if (hit) {
      e.preventDefault();
      e.stopPropagation();
      if (isDoubleClick) {
        const sel = window.getSelection();
        if (sel) sel.removeAllRanges();
        UI.hideSelectionBubble();
      }
      seekToSentence(hit.sentenceIndex, hit.spokenOffset);
    } else if (isAltClick) {
      const plan = Adapters && Adapters.getReadingPlan(point, { codeBlockMode: settings.codeBlockMode });
      if (plan) {
        e.preventDefault();
        e.stopPropagation();
        startReading(plan, { source: 'point', isAdapterPlan: true });
        return;
      }
      const doc = Extractor.extractDocFromPoint(point, { codeBlockMode: settings.codeBlockMode });
      if (doc && doc.text) {
        e.preventDefault();
        e.stopPropagation();
        startReading(doc, { source: 'point' });
      }
    }
  }

  function handleReadingKeyDown(e) {
    if (state === 'idle' || pickModeActive) return;
    if (Dom.isEditableTarget(document.activeElement) || Dom.isEditableTarget(e.target)) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;

    if (e.key === ' ' || e.code === 'Space') {
      e.preventDefault();
      togglePauseResume();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      prevSentence();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      nextSentence();
    } else if (e.key === '[') {
      e.preventDefault();
      changeRateByStep(-1);
    } else if (e.key === ']') {
      e.preventDefault();
      changeRateByStep(1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      if (!UI.closeRatePopover()) {
        stopReading();
      }
    }
  }

  function handleLayoutChange() {
    UI.hideSelectionBubble();
    if (state === 'idle' || activeSentenceIndex < 0) return;
    if (layoutRafId !== null) return;
    layoutRafId = requestAnimationFrame(() => {
      layoutRafId = null;
      renderOverlay({ allowAutoScroll: false });
      UI.applyCapsulePosition();
    });
  }

  function handleSpaNavigation() {
    if (state === 'idle') return;
    const currentUrl = TextEngine.normalizePageUrl(window.location.href);
    if (readingStartUrl && currentUrl !== readingStartUrl) {
      stopReading();
      UI.showNotice('检测到页面切换，已停止朗读');
    }
  }

  function attachTrackerListeners() {
    if (trackerListenersAttached) return;
    trackerListenersAttached = true;
    window.addEventListener('scroll', handleLayoutChange, { capture: true, passive: true });
    window.addEventListener('resize', handleLayoutChange, { passive: true });
    window.addEventListener('wheel', Overlay.markUserScrollIntent, { capture: true, passive: true });
    window.addEventListener('touchmove', Overlay.markUserScrollIntent, { capture: true, passive: true });
    window.addEventListener('popstate', handleSpaNavigation);
    window.addEventListener('hashchange', handleSpaNavigation);
    document.addEventListener('click', handleClickToSeek, true);
    document.addEventListener('dblclick', handleClickToSeek, true);
    document.addEventListener('keydown', handleReadingKeyDown, true);
    spaWatcherTimer = setInterval(handleSpaNavigation, 1000);
  }

  function detachTrackerListeners() {
    if (!trackerListenersAttached) return;
    trackerListenersAttached = false;
    if (layoutRafId !== null) {
      cancelAnimationFrame(layoutRafId);
      layoutRafId = null;
    }
    window.removeEventListener('scroll', handleLayoutChange, { capture: true });
    window.removeEventListener('resize', handleLayoutChange);
    window.removeEventListener('wheel', Overlay.markUserScrollIntent, { capture: true });
    window.removeEventListener('touchmove', Overlay.markUserScrollIntent, { capture: true });
    window.removeEventListener('popstate', handleSpaNavigation);
    window.removeEventListener('hashchange', handleSpaNavigation);
    document.removeEventListener('click', handleClickToSeek, true);
    document.removeEventListener('dblclick', handleClickToSeek, true);
    document.removeEventListener('keydown', handleReadingKeyDown, true);
    if (spaWatcherTimer !== null) {
      clearInterval(spaWatcherTimer);
      spaWatcherTimer = null;
    }
  }

  // ========== 混合同步追踪与双引擎播放调度 ==========

  function getActiveElapsedMs(timing) {
    if (!timing) return 0;
    const now = timing.pausedAt > 0 ? timing.pausedAt : performance.now();
    return Math.max(0, now - timing.startedAt - timing.pausedTotalMs);
  }

  function stopFallbackTracker() {
    if (fallbackRafId !== null) { cancelAnimationFrame(fallbackRafId); fallbackRafId = null; }
    if (startSafeguardTimer !== null) { clearTimeout(startSafeguardTimer); startSafeguardTimer = null; }
    if (nativeWatchdogTimer !== null) { clearTimeout(nativeWatchdogTimer); nativeWatchdogTimer = null; }
  }

  function startFallbackTracker(timing) {
    if (fallbackRafId !== null) { cancelAnimationFrame(fallbackRafId); fallbackRafId = null; }
    if (!timing || state !== 'playing' || currentUtterance !== timing.utterance) return;

    const tick = () => {
      fallbackRafId = null;
      if (state !== 'playing' || currentUtterance !== timing.utterance) return;

      const activeElapsed = getActiveElapsedMs(timing);
      const shouldEstimate = timing.hasAdvancedBoundary
        ? (activeElapsed - timing.lastBoundaryActiveMs > 1100)
        : (activeElapsed >= 280);

      if (shouldEstimate && timing.sentence.spokenText.length > 0) {
        const msPerUnit = estimatedMsPerUnit / Math.max(0.5, settings.rate);
        const deltaMs = Math.max(0, activeElapsed - timing.fallbackBaseActiveMs);
        const baseWeight = timing.sentence.charWeights[timing.fallbackBaseSpokenIndex] || 0;
        let nextSpokenIdx = TextEngine.findCharIndexForWeight(
          timing.sentence.charWeights,
          timing.fallbackBaseSpokenIndex,
          baseWeight + deltaMs / msPerUnit
        );
        while (nextSpokenIdx + 1 < timing.sentence.spokenText.length && /\s/.test(timing.sentence.spokenText[nextSpokenIdx])) {
          nextSpokenIdx++;
        }
        if (nextSpokenIdx !== activeSpokenIndex) {
          updateHighlightFromSpokenPos(timing.sentence, nextSpokenIdx, 0, { allowAutoScroll: true });
        }
      }
      fallbackRafId = requestAnimationFrame(tick);
    };

    fallbackRafId = requestAnimationFrame(tick);
  }

  function calibrateSpeechSpeed(timing) {
    if (!timing || !timing.speechStarted) return;
    const totalWeight = timing.sentence.totalWeight - (timing.sentence.charWeights[timing.baseSpokenOffset] || 0);
    if (totalWeight < 5) return;
    const activeElapsed = getActiveElapsedMs(timing);
    if (activeElapsed < 400) return;

    const observed = (activeElapsed * Math.max(0.5, settings.rate)) / totalWeight;
    estimatedMsPerUnit = estimatedMsPerUnit * 0.65 + Math.max(110, Math.min(420, observed)) * 0.35;
  }

  function notifyBackgroundUpdate(extra = {}) {
    const remSec = TextEngine.estimateRemainingSeconds(sentences, sentenceIndex, settings.rate, estimatedMsPerUnit);
    safeSendRuntimeMessage({
      type: 'TAB_SESSION_UPDATE',
      state,
      currentIndex: sentenceIndex,
      remainingSeconds: remSec,
      engine: activeEngineInSentence,
      rate: settings.rate,
      ...extra
    });
  }

  function pauseAtPostBodyBoundary(nextIndex) {
    stopFallbackTracker();
    currentUtterance = null;
    utteranceTiming = null;
    if (Settings.isOffscreenEngine(activeEngineInSentence)) safeSendRuntimeMessage({ type: 'BG_OFFSCREEN_STOP' });
    try { speechSynthesis.cancel(); } catch (_) {}

    state = 'paused';
    awaitingContinueConfirm = true;
    sentenceIndex = nextIndex;
    activeSentenceIndex = nextIndex;
    pausedSpokenOffset = 0;
    activeSpokenIndex = 0;

    if (sentences[nextIndex]) {
      updateHighlightFromSpokenPos(sentences[nextIndex], 0, 0, { allowAutoScroll: false });
    }
    UI.expandCapsuleIfCollapsed();
    refreshCapsule();
    notifyBackgroundUpdate();
  }

  function advanceAfterSentence(finishedIndex) {
    if (pauseAfterIndices.has(finishedIndex) && finishedIndex + 1 < sentences.length) {
      pauseAfterIndices.delete(finishedIndex);
      pauseAtPostBodyBoundary(finishedIndex + 1);
      return;
    }
    speakSentence(finishedIndex + 1, 0);
  }

  function speakSentenceNative(index, spokenOffset = 0) {
    const sentence = sentences[index];
    const baseOffset = Math.max(0, Math.min(Math.max(0, sentence.spokenText.length - 1), spokenOffset));
    const sliceText = sentence.spokenText.slice(baseOffset);
    if (!sliceText.trim()) {
      advanceAfterSentence(index);
      return;
    }

    activeEngineInSentence = 'native';
    const utterance = new SpeechSynthesisUtterance(sliceText);
    const voice = getSelectedVoiceForLang(sentence.lang);
    if (voice) {
      utterance.voice = voice;
      utterance.lang = voice.lang;
    } else {
      utterance.lang = sentence.lang === 'en' ? 'en-US' : 'zh-CN';
    }
    utterance.rate = Math.max(0.5, Math.min(2.5, settings.rate || 1.0));
    utterance.pitch = 1.0;

    const timing = {
      utterance,
      sentence,
      baseSpokenOffset: baseOffset,
      startedAt: performance.now(),
      speechStarted: false,
      pausedAt: 0,
      pausedTotalMs: 0,
      boundaryCount: 0,
      hasAdvancedBoundary: false,
      lastBoundaryActiveMs: 0,
      fallbackBaseSpokenIndex: baseOffset,
      fallbackBaseActiveMs: 0
    };
    utteranceTiming = timing;

    utterance.onstart = () => {
      if (state !== 'playing' || currentUtterance !== utterance) return;
      timing.startedAt = performance.now();
      timing.speechStarted = true;
      timing.pausedAt = 0;
      timing.pausedTotalMs = 0;
      timing.fallbackBaseActiveMs = 0;
      startFallbackTracker(timing);
    };

    utterance.onboundary = (event) => {
      if (state !== 'playing' || currentUtterance !== utterance) return;
      if (event && event.name && event.name !== 'word' && event.name !== 'sentence') return;
      if (!event || typeof event.charIndex !== 'number' || event.charIndex < 0) return;

      const absSpokenIdx = Math.max(0, Math.min(sentence.spokenText.length - 1, baseOffset + event.charIndex));
      if (!timing.speechStarted) {
        timing.startedAt = performance.now();
        timing.speechStarted = true;
        startFallbackTracker(timing);
      }

      const activeElapsed = getActiveElapsedMs(timing);
      timing.boundaryCount++;
      if (event.charIndex > 0 || timing.boundaryCount >= 2) timing.hasAdvancedBoundary = true;
      timing.lastBoundaryActiveMs = activeElapsed;
      timing.fallbackBaseSpokenIndex = absSpokenIdx;
      timing.fallbackBaseActiveMs = activeElapsed;

      const explicitLen = typeof event.charLength === 'number' && event.charLength > 0 ? event.charLength : 0;
      updateHighlightFromSpokenPos(sentence, absSpokenIdx, explicitLen, { allowAutoScroll: true });
    };

    utterance.onend = () => {
      if (state === 'playing' && currentUtterance === utterance) {
        calibrateSpeechSpeed(timing);
        advanceAfterSentence(index);
      }
    };

    utterance.onerror = (event) => {
      if (event && (event.error === 'canceled' || event.error === 'interrupted')) return;
      if (state === 'playing' && currentUtterance === utterance) {
        advanceAfterSentence(index);
      }
    };

    currentUtterance = utterance;
    refreshCapsule();
    notifyBackgroundUpdate();
    speechSynthesis.speak(utterance);

    startSafeguardTimer = setTimeout(() => {
      startSafeguardTimer = null;
      if (state === 'playing' && currentUtterance === utterance && !timing.speechStarted) {
        timing.startedAt = performance.now();
        timing.speechStarted = true;
        startFallbackTracker(timing);
      }
    }, 450);

    const remainWeight = Math.max(5, sentence.totalWeight - (sentence.charWeights[baseOffset] || 0));
    const watchdogMs = Math.max(14000, (remainWeight * 420) / Math.max(0.5, settings.rate) + 12000);
    nativeWatchdogTimer = setTimeout(() => {
      if (state === 'playing' && currentUtterance === utterance) {
        speechSynthesis.cancel();
        advanceAfterSentence(index);
      }
    }, watchdogMs);
  }

  async function speakSentenceAi(index) {
    const sentence = sentences[index];
    const sid = activeSessionId;
    const targetEngine = settings.engine === 'azure' ? 'azure' : 'openai';
    activeEngineInSentence = targetEngine;
    currentUtterance = null;
    utteranceTiming = null;
    refreshCapsule();
    notifyBackgroundUpdate();

    const prefetchItems = [];
    for (let k = 1; k <= 2; k++) {
      if (index + k < sentences.length) {
        prefetchItems.push({
          spokenText: sentences[index + k].spokenText,
          lang: sentences[index + k].lang || 'zh'
        });
      }
    }

    const res = await safeSendRuntimeMessage({
      type: 'BG_PLAY_AI_SENTENCE',
      sessionId: sid,
      index,
      engine: targetEngine,
      spokenText: sentence.spokenText,
      lang: sentence.lang || 'zh',
      prefetchItems,
      rate: settings.rate
    });

    if (state !== 'playing' || activeSessionId !== sid || sentenceIndex !== index) return;

    if (!res || !res.ok) {
      if (res && res.stale) return;
      const engName = Settings.getEngineLabel(targetEngine);
      const errMsg = (res && res.error) || `${engName}合成失败`;
      if (settings.aiFallbackToNative) {
        UI.showNotice(`${engName}不可用，已自动切换系统语音（${errMsg.slice(0, 48)}）`, 3600);
        speakSentenceNative(index, 0);
      } else {
        state = 'paused';
        UI.showNotice(`${engName}失败：${errMsg.slice(0, 60)}`, 4000);
        renderOverlay({ allowAutoScroll: false });
        notifyBackgroundUpdate({ errorMessage: errMsg });
      }
    }
  }

  function speakSentence(index, spokenOffset = 0) {
    stopFallbackTracker();
    if (currentUtterance !== null || activeEngineInSentence === 'native') {
      try { speechSynthesis.cancel(); } catch (_) {}
    }

    if (index >= sentences.length) {
      saveReadingBookmark(-1);
      state = 'idle';
      utteranceTiming = null;
      currentUtterance = null;
      activeSentenceIndex = -1;
      sentences = [];
      sentenceIndex = 0;
      Overlay.destroy();
      detachTrackerListeners();
      UI.removeCapsule();
      refreshCopyFab();
      safeSendRuntimeMessage({ type: 'TAB_SESSION_STOP' });
      UI.showNotice('✅ 朗读完成', 2200);
      return;
    }

    sentenceIndex = index;
    activeSentenceIndex = index;
    pausedSpokenOffset = spokenOffset;

    updateHighlightFromSpokenPos(sentences[index], spokenOffset, 0, {
      allowAutoScroll: true,
      forceAutoScroll: true
    });

    if (index >= 1) saveReadingBookmark(index);

    if (Settings.isOffscreenEngine(settings.engine)) {
      speakSentenceAi(index);
    } else {
      speakSentenceNative(index, spokenOffset);
    }
  }

  async function startReading(docOrPlan, opts = {}) {
    stopReading(true);
    UI.dismissResumeToast();
    UI.hideSelectionBubble();

    if (opts.settings) {
      settings = Settings.normalizeSettings({ ...settings, ...opts.settings });
    } else if (opts.rate || opts.voiceName) {
      settings = Settings.normalizeSettings({
        ...settings,
        rate: opts.rate || settings.rate,
        selectedVoice: opts.voiceName || settings.selectedVoice
      });
    }

    const splitOpts = { cleanUrls: settings.cleanUrls, cleanCitations: settings.cleanCitations };
    pauseAfterIndices = new Set();
    if (opts.isAdapterPlan && docOrPlan && docOrPlan.bodyDoc) {
      const bodySentences = TextEngine.splitDocIntoSentences(docOrPlan.bodyDoc, splitOpts);
      const belowDocs = Array.isArray(docOrPlan.belowDocs) && docOrPlan.belowDocs.length > 0
        ? docOrPlan.belowDocs
        : (docOrPlan.belowDoc && docOrPlan.belowDoc.text ? [docOrPlan.belowDoc] : []);

      let combined = bodySentences.slice();
      const belowGroups = [];
      for (const bDoc of belowDocs) {
        const group = TextEngine.splitDocIntoSentences(bDoc, splitOpts);
        if (group.length > 0) belowGroups.push(group);
      }

      if (docOrPlan.shouldPauseAfterBody && bodySentences.length > 0 && belowGroups.length > 0) {
        pauseAfterIndices.add(bodySentences.length - 1);
      }

      for (let g = 0; g < belowGroups.length; g++) {
        combined = combined.concat(belowGroups[g]);
        if (docOrPlan.pauseAfterEachBelow && g < belowGroups.length - 1) {
          pauseAfterIndices.add(combined.length - 1);
        }
      }

      sentences = combined;
      pauseBannerMessage = docOrPlan.pauseBannerMessage || '📌 贴文正文已朗读完毕';
    } else {
      sentences = TextEngine.splitDocIntoSentences(docOrPlan, splitOpts);
    }
    awaitingContinueConfirm = false;

    if (sentences.length === 0) {
      UI.showNotice('未检测到可朗读的文字');
      return false;
    }

    currentReadingSource = opts.source || 'article';
    readingStartUrl = TextEngine.normalizePageUrl(window.location.href);

    let startIdx = 0;
    if (opts.resumeBookmark) {
      const bm = opts.resumeBookmark;
      const hitIdx = bm.snippet ? sentences.findIndex(s => s.text.startsWith(bm.snippet.slice(0, 18))) : -1;
      if (hitIdx >= 0) startIdx = hitIdx;
      else if (typeof bm.sentenceIndex === 'number') startIdx = Math.max(0, Math.min(sentences.length - 1, bm.sentenceIndex));
    }

    state = 'playing';
    Overlay.resetScrollCooldown();
    activeEngineInSentence = settings.engine;

    const remSec = TextEngine.estimateRemainingSeconds(sentences, startIdx, settings.rate, estimatedMsPerUnit);
    const startResp = await safeSendRuntimeMessage({
      type: 'TAB_SESSION_START',
      title: document.title || '当前网页',
      url: window.location.href,
      engine: settings.engine,
      rate: settings.rate,
      sentences: sentences.map(s => ({ text: s.text, spokenText: s.spokenText, lang: s.lang })),
      currentIndex: startIdx,
      remainingSeconds: remSec
    });

    if (state !== 'playing') return false;
    activeSessionId = (startResp && startResp.sessionId) ? startResp.sessionId : (activeSessionId + 1);
    speakSentence(startIdx, 0);
    return true;
  }

  function pauseReading() {
    if (state !== 'playing') return;
    state = 'paused';
    pausedSpokenOffset = activeSpokenIndex;
    stopFallbackTracker();

    if (Settings.isOffscreenEngine(activeEngineInSentence)) {
      safeSendRuntimeMessage({ type: 'BG_OFFSCREEN_PAUSE' });
    } else {
      currentUtterance = null;
      if (utteranceTiming && utteranceTiming.pausedAt === 0) utteranceTiming.pausedAt = performance.now();
      try { speechSynthesis.cancel(); } catch (_) {}
    }

    renderOverlay({ allowAutoScroll: false });
    notifyBackgroundUpdate();
  }

  async function resumeReading() {
    if (state !== 'paused') return;
    const wasConfirming = awaitingContinueConfirm;
    awaitingContinueConfirm = false;
    state = 'playing';
    renderOverlay({ allowAutoScroll: false });
    notifyBackgroundUpdate();

    if (!wasConfirming && Settings.isOffscreenEngine(activeEngineInSentence) && activeEngineInSentence === settings.engine) {
      const res = await safeSendRuntimeMessage({ type: 'BG_OFFSCREEN_RESUME', rate: settings.rate });
      if (!res || !res.ok) speakSentence(sentenceIndex, 0);
    } else {
      speakSentence(sentenceIndex, wasConfirming ? 0 : pausedSpokenOffset);
    }
  }

  function togglePauseResume() {
    if (state === 'playing') pauseReading();
    else if (state === 'paused') resumeReading();
  }

  function seekToSentence(index, spokenOffset = 0) {
    if (sentences.length === 0) return;
    const clamped = Math.max(0, Math.min(sentences.length - 1, index));
    awaitingContinueConfirm = false;
    for (const pIdx of Array.from(pauseAfterIndices)) {
      if (clamped > pIdx) pauseAfterIndices.delete(pIdx);
    }
    if (Settings.isOffscreenEngine(activeEngineInSentence)) safeSendRuntimeMessage({ type: 'BG_OFFSCREEN_STOP' });
    state = 'playing';
    Overlay.resetScrollCooldown();
    speakSentence(clamped, spokenOffset);
  }

  function prevSentence() { if (sentences.length > 0) seekToSentence(Math.max(0, sentenceIndex - 1), 0); }
  function nextSentence() { if (sentences.length > 0) seekToSentence(Math.min(sentences.length - 1, sentenceIndex + 1), 0); }

  function stopReading(silent = false, fromBackground = false) {
    const wasActive = state !== 'idle' || currentUtterance !== null || sentences.length > 0;
    stopFallbackTracker();
    if (rateSliderDebounce) { clearTimeout(rateSliderDebounce); rateSliderDebounce = null; }
    utteranceTiming = null;
    currentUtterance = null;
    const wasPlayingOffscreen = Settings.isOffscreenEngine(activeEngineInSentence);

    // 严禁空闲标签页调用全局 speechSynthesis.cancel()，防止刷新/切换其他网页中断当前朗读
    if (wasActive) {
      try { speechSynthesis.cancel(); } catch (_) {}
      if (wasPlayingOffscreen && !fromBackground) safeSendRuntimeMessage({ type: 'BG_OFFSCREEN_STOP' });
    }

    state = 'idle';
    sentences = [];
    sentenceIndex = 0;
    activeSentenceIndex = -1;
    activeSpokenIndex = 0;
    pausedSpokenOffset = 0;
    pauseAfterIndices = new Set();
    awaitingContinueConfirm = false;
    Overlay.destroy();
    detachTrackerListeners();

    if (!silent) {
      UI.removeCapsule();
      refreshCopyFab();
    }
    if (wasActive && !silent && !fromBackground) {
      safeSendRuntimeMessage({ type: 'TAB_SESSION_STOP' });
    }
  }

  function applyLiveSettingsChange(nextSettings) {
    const prev = settings;
    settings = Settings.normalizeSettings(nextSettings);
    if (!settings.selectionBubble) UI.hideSelectionBubble();
    if (state === 'idle') return;

    const rateChanged = Math.abs(prev.rate - settings.rate) > 0.01;
    const voiceChanged = prev.selectedVoice !== settings.selectedVoice || prev.autoDetectLanguage !== settings.autoDetectLanguage;
    const engineChanged = prev.engine !== settings.engine ||
      prev.azureRegion !== settings.azureRegion ||
      prev.azureApiKey !== settings.azureApiKey ||
      prev.azureVoice !== settings.azureVoice ||
      prev.azureEnglishVoice !== settings.azureEnglishVoice ||
      prev.aiBaseUrl !== settings.aiBaseUrl ||
      prev.aiVoice !== settings.aiVoice ||
      prev.aiModel !== settings.aiModel;

    if (prev.spotlightMode !== settings.spotlightMode) {
      renderOverlay({ allowAutoScroll: false });
    } else {
      refreshCapsule();
    }

    if (state === 'playing') {
      if (engineChanged) {
        if (Settings.isOffscreenEngine(activeEngineInSentence)) safeSendRuntimeMessage({ type: 'BG_OFFSCREEN_STOP' });
        speakSentence(sentenceIndex, settings.engine === 'native' ? activeSpokenIndex : 0);
      } else if (activeEngineInSentence === 'native' && (rateChanged || voiceChanged)) {
        speakSentence(sentenceIndex, activeSpokenIndex);
      }
    }
  }

  // ========== 绑定 UI 回调与全局交互事件 ==========

  UI.setHandlers({
    onPrev: prevSentence,
    onNext: nextSentence,
    onTogglePause: togglePauseResume,
    onConfirmContinue: resumeReading,
    onStop: () => stopReading(),
    onStepRate: changeRateByStep,
    onSetRate: setRateLive,
    onToggleEngine: () => {
      const order = ['native', 'azure', 'openai'];
      const curIdx = order.indexOf(settings.engine);
      const targetEngine = order[(curIdx + 1) % order.length];
      persistSettingPatch({ engine: targetEngine });
      applyLiveSettingsChange({ ...settings, engine: targetEngine });
    },
    onToggleSpotlight: () => {
      const nextSpot = !settings.spotlightMode;
      persistSettingPatch({ spotlightMode: nextSpot });
      applyLiveSettingsChange({ ...settings, spotlightMode: nextSpot });
    },
    onOpenSidePanel: () => safeSendRuntimeMessage({ type: 'BG_OPEN_SIDE_PANEL' }),
    onCopyAdapterBody: () => copyAdapterBody(null),
    onSeekRatio: (ratio) => {
      if (sentences.length > 0) seekToSentence(Math.min(sentences.length - 1, Math.floor(ratio * sentences.length)), 0);
    },
    onRequestRefresh: refreshCapsule
  });

  document.addEventListener('mousedown', (e) => {
    if (e.button === 2 && !(e.target && Dom.isOwnUiElement(e.target))) {
      const pt = Dom.getCaretPoint(e.clientX, e.clientY);
      if (pt) lastContextPoint = pt;
    }
    UI.handleDocumentMouseDown(e);
  }, true);

  document.addEventListener('contextmenu', (e) => {
    if (!(e.target && Dom.isOwnUiElement(e.target))) {
      const pt = Dom.getCaretPoint(e.clientX, e.clientY);
      if (pt) lastContextPoint = pt;
    }
  }, true);

  document.addEventListener('mouseup', (e) => {
    if (e.button !== 0 || pickModeActive || (e.target && Dom.isOwnUiElement(e.target))) return;
    if (selectionBubbleTimer) clearTimeout(selectionBubbleTimer);
    selectionBubbleTimer = setTimeout(() => {
      selectionBubbleTimer = null;
      if (!settings.selectionBubble || pickModeActive || Dom.isEditableTarget(document.activeElement)) {
        UI.hideSelectionBubble();
        return;
      }
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0 || sel.toString().trim().length < 2) {
        UI.hideSelectionBubble();
        return;
      }
      const range = sel.getRangeAt(0);
      const rects = range.getClientRects();
      const anchorRect = rects && rects.length > 0 ? rects[0] : range.getBoundingClientRect();
      if (!anchorRect || (anchorRect.width < 2 && anchorRect.height < 2)) {
        UI.hideSelectionBubble();
        return;
      }
      UI.showSelectionBubble(anchorRect, () => {
        const doc = Extractor.extractSelectionDoc();
        if (doc && doc.text) startReading(doc, { source: 'selection' });
      });
    }, 50);
  });

  // ========== Chrome 消息路由 ==========

  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
      if (!request || !request.type) return false;

      switch (request.type) {
        case 'GET_SELECTED_TEXT':
          sendResponse({ text: window.getSelection().toString().trim() });
          break;

        case 'EXTRACT_ARTICLE_FOR_QUEUE': {
          const doc = Extractor.extractArticleDoc({ codeBlockMode: settings.codeBlockMode });
          const list = TextEngine.splitDocIntoSentences(doc, {
            cleanUrls: settings.cleanUrls,
            cleanCitations: settings.cleanCitations
          });
          sendResponse({
            ok: list.length > 0,
            title: document.title || '未命名网页',
            url: window.location.href,
            sentences: list.map(s => s.text)
          });
          break;
        }

        case 'PLAY_SELECTED': {
          const doc = Extractor.extractSelectionDoc();
          if (doc && doc.text) {
            startReading(doc, { source: 'selection', settings: request.settings, rate: request.rate, voiceName: request.voiceName })
              .then(ok => sendResponse({ ok }));
            return true;
          }
          sendResponse({ ok: false });
          break;
        }

        case 'READ_PAGE': {
          exitPickMode();
          const plan = Adapters && Adapters.getReadingPlan(null, { codeBlockMode: settings.codeBlockMode });
          if (plan) {
            startReading(plan, { source: 'article', isAdapterPlan: true, settings: request.settings, rate: request.rate, voiceName: request.voiceName })
              .then(ok => sendResponse({ ok }));
            return true;
          }
          startReading(Extractor.extractArticleDoc({ codeBlockMode: settings.codeBlockMode }), {
            source: 'article', settings: request.settings, rate: request.rate, voiceName: request.voiceName
          }).then(ok => sendResponse({ ok }));
          return true;
        }

        case 'COPY_X_POST':
          copyAdapterBody(null).then(res => sendResponse(res));
          return true;

        case 'START_PICK_MODE':
          enterPickMode({ settings: request.settings });
          sendResponse({ ok: true });
          break;

        case 'READ_FROM_LAST_CONTEXT': {
          exitPickMode();
          let point = lastContextPoint;
          if (point && point.node && !point.node.isConnected && Number.isFinite(point.clientX)) {
            point = Dom.getCaretPoint(point.clientX, point.clientY);
          }
          if (!point || !point.node || !point.node.isConnected) {
            const sel = window.getSelection();
            if (sel && sel.anchorNode) point = { node: sel.anchorNode, offset: sel.anchorOffset || 0 };
          }
          if (point) {
            const plan = Adapters && Adapters.getReadingPlan(point, { codeBlockMode: settings.codeBlockMode });
            if (plan) {
              startReading(plan, { source: 'point', isAdapterPlan: true, settings: request.settings, rate: request.rate, voiceName: request.voiceName })
                .then(ok => sendResponse({ ok }));
              return true;
            }
            const doc = Extractor.extractDocFromPoint(point, { codeBlockMode: settings.codeBlockMode });
            if (doc && doc.text) {
              startReading(doc, { source: 'point', settings: request.settings, rate: request.rate, voiceName: request.voiceName })
                .then(ok => sendResponse({ ok }));
              return true;
            }
            sendResponse({ ok: false });
          } else {
            enterPickMode({ settings: request.settings });
            sendResponse({ ok: true, mode: 'pick' });
          }
          break;
        }

        case 'PAUSE': pauseReading(); sendResponse({ ok: true }); break;
        case 'RESUME': resumeReading(); sendResponse({ ok: true }); break;
        case 'STOP': exitPickMode(); stopReading(false, false); sendResponse({ ok: true }); break;
        case 'STOP_FROM_BG': exitPickMode(); stopReading(false, true); sendResponse({ ok: true }); break;
        case 'SEEK_TO': seekToSentence(request.index || 0, 0); sendResponse({ ok: true }); break;
        case 'SETTINGS_UPDATED': if (request.settings) applyLiveSettingsChange(request.settings); sendResponse({ ok: true }); break;
        case 'SHOW_NOTICE': if (request.message) UI.showNotice(request.message); sendResponse({ ok: true }); break;

        case 'AI_AUDIO_PROGRESS': {
          if (state === 'playing' && Settings.isOffscreenEngine(activeEngineInSentence) &&
              request.sessionId === activeSessionId && request.index === sentenceIndex && sentences[sentenceIndex]) {
            const sentence = sentences[sentenceIndex];
            const duration = request.duration || 0;
            if (duration > 0 && sentence.totalWeight > 0) {
              const ratio = Math.max(0, Math.min(0.995, (request.currentTime || 0) / duration));
              let nextIdx = TextEngine.findCharIndexForWeight(sentence.charWeights, 0, ratio * sentence.totalWeight);
              while (nextIdx + 1 < sentence.spokenText.length && /\s/.test(sentence.spokenText[nextIdx])) nextIdx++;
              if (nextIdx !== activeSpokenIndex) {
                updateHighlightFromSpokenPos(sentence, nextIdx, 0, { allowAutoScroll: true });
              }
            }
          }
          sendResponse({ ok: true });
          break;
        }

        case 'AI_AUDIO_ENDED':
          if (state === 'playing' && Settings.isOffscreenEngine(activeEngineInSentence) &&
              request.sessionId === activeSessionId && request.index === sentenceIndex) {
            advanceAfterSentence(sentenceIndex);
          }
          sendResponse({ ok: true });
          break;

        case 'AI_AUDIO_ERROR':
          if (state === 'playing' && Settings.isOffscreenEngine(activeEngineInSentence) &&
              request.sessionId === activeSessionId && request.index === sentenceIndex) {
            if (settings.aiFallbackToNative) {
              UI.showNotice(`${Settings.getEngineLabel(activeEngineInSentence)}播放异常，已切换系统语音`);
              speakSentenceNative(sentenceIndex, 0);
            } else {
              advanceAfterSentence(sentenceIndex);
            }
          }
          sendResponse({ ok: true });
          break;

        case 'GET_STATE':
          sendResponse({ state, pickModeActive, sentenceIndex, totalSentences: sentences.length, engine: activeEngineInSentence });
          break;
      }
      return true;
    });
  }

  window.addEventListener('beforeunload', () => {
    if (fabCheckTimer) { clearInterval(fabCheckTimer); fabCheckTimer = null; }
    exitPickMode();
    UI.hideSelectionBubble();
    UI.dismissResumeToast();
    UI.removeCopyFab();
    // 仅当前标签页正在朗读或暂停时才停止并通知后台；空闲标签页绝不触发全局 speechSynthesis.cancel()
    if (state !== 'idle') {
      stopReading(false, false);
    }
  });

  initSettings();
})();
