// content.js - V2.0 页面朗读引擎：正文识别、听觉清洗映射、Shadow DOM 灵动岛、同步光标、划词气泡、断点续听与多引擎协作

(function () {
  'use strict';

  if (window.__ttsReaderInjected) return;
  window.__ttsReaderInjected = true;

  const Settings = window.TTSSettings;
  const TextEngine = window.TTSTextEngine;

  // ---------- 全局运行时状态 ----------

  let settings = Settings ? { ...Settings.DEFAULT_SETTINGS } : {
    rate: 1.0,
    engine: 'native',
    selectedVoice: 'auto',
    autoDetectLanguage: true,
    aiBaseUrl: 'https://api.openai.com/v1',
    aiApiKey: '',
    aiModel: 'tts-1',
    aiVoice: 'alloy',
    aiFallbackToNative: true,
    codeBlockMode: 'announce',
    cleanUrls: true,
    cleanCitations: true,
    selectionBubble: true,
    spotlightMode: false,
    autoResumePrompt: true
  };

  let state = 'idle'; // 'idle' | 'playing' | 'paused'
  let activeSessionId = 0;
  let activeEngineInSentence = 'native'; // 'native' | 'openai'
  let currentUtterance = null;
  let sentenceIndex = 0;
  let sentences = [];
  let currentReadingSource = 'article'; // 'article' | 'point' | 'selection'
  let readingStartUrl = '';
  let pauseAfterIndex = -1;             // X 贴文正文末尾句索引，读完该句后自动暂停等待确认
  let awaitingContinueConfirm = false;  // 是否正等待用户确认继续朗读正文以下内容

  // 可靠暂停与断点重读偏移（基于 spokenText 字符索引）
  let activeSpokenIndex = 0;
  let pausedSpokenOffset = 0;
  let nativeWatchdogTimer = null;

  // 记录最近一次右键点击位置
  let lastContextPoint = null;

  // 点选模式状态
  let pickModeActive = false;
  let hoveredPickEl = null;

  // 同步高亮与聚光灯追踪状态
  let overlayEl = null;
  let scrimTopEl = null;
  let scrimBottomEl = null;
  let sentenceLayerEl = null;
  let wordLayerEl = null;

  let activeSentenceIndex = -1;
  let activeCursorIndex = 0;   // displayText 字符索引
  let activeWordStart = 0;     // displayText 字符索引
  let activeWordLength = 1;    // displayText 字符长度
  let currentDarkMode = false;

  let layoutRafId = null;
  let fallbackRafId = null;
  let startSafeguardTimer = null;
  let trackerListenersAttached = false;
  let spaWatcherTimer = null;
  let lastAutoScrollTime = -Infinity;
  let lastUserScrollTime = -Infinity;

  let estimatedMsPerUnit = 220;
  let utteranceTiming = null;

  // Shadow DOM UI 宿主状态
  let uiHost = null;
  let uiShadow = null;
  let capsuleEl = null;
  let capsuleCollapsed = false;
  let capsuleCustomPos = null; // { left, top }
  let ratePopoverOpen = false;
  let rateWheelLastAt = 0;
  let rateSliderDebounce = null;
  let bubbleEl = null;
  let pickBannerEl = null;
  let noticeEl = null;
  let noticeTimer = null;
  let resumeToastEl = null;
  let resumeToastTimer = null;
  let selectionBubbleTimer = null;
  let xCopyFabEl = null;
  let xFabCheckTimer = null;

  const IGNORED_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'IFRAME', 'CANVAS',
    'VIDEO', 'AUDIO', 'NAV', 'HEADER', 'FOOTER', 'ASIDE',
    'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'TEMPLATE'
  ]);

  const BLOCK_TAGS = new Set([
    'P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'LI', 'BLOCKQUOTE', 'PRE', 'TR', 'SECTION', 'ARTICLE',
    'MAIN', 'DD', 'DT', 'FIGCAPTION', 'BR'
  ]);

  const NOISY_CLASS_ID_RE = /\b(ads?|advert|advertisement|sidebar|side-bar|comment|comments|share|social|related|recommend|toolbar|menu|nav|navbar|breadcrumb|pagination|cookie|popup|modal|footer|header|toc|table-of-contents)\b/i;
  const POSITIVE_CLASS_ID_RE = /(article|post|entry|content|main|story|text|body|detail|markdown|rich_media_content|prose)/i;

  const KNOWN_ARTICLE_SELECTORS = [
    '#js_content',
    '.rich_media_content',
    '.Post-RichText',
    '.RichContent-inner',
    '.markdown-body',
    '#content_views',
    '[itemprop="articleBody"]',
    '.article-content',
    '.post-content',
    '.entry-content',
    '.article-body',
    '#mw-content-text .mw-parser-output'
  ];

  // ========== 辅助通信与配置同步 ==========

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

  async function initSettings() {
    if (Settings && typeof Settings.loadSettings === 'function') {
      try {
        settings = await Settings.loadSettings();
      } catch (_) {}
    }
    if (settings.autoResumePrompt) {
      setTimeout(() => checkResumeBookmarkPrompt(), 800);
    }
    initXQuickCopyFab();
  }

  function persistSettingPatch(patch) {
    settings = Settings ? Settings.normalizeSettings({ ...settings, ...patch }) : { ...settings, ...patch };
    safeSendRuntimeMessage({ type: 'BG_UPDATE_SETTINGS', patch }).catch(() => {});
  }

  // ========== 语音选择（支持自动中英切音） ==========

  function getVoices() {
    try {
      return speechSynthesis.getVoices() || [];
    } catch (_) {
      return [];
    }
  }

  function pickBestChineseVoice() {
    const voices = getVoices();
    const zhVoices = voices.filter(v => (v.lang || '').toLowerCase().startsWith('zh'));
    if (zhVoices.length === 0) return null;

    const priority = [
      (v) => /enhanced|premium|neural/i.test(v.name),
      (v) => /siri/i.test(v.name),
      (v) => /tingting|xiaoxiao|yunjian|meijia|sin-ji/i.test(v.name),
      (v) => /cn|hans/i.test(v.lang)
    ];

    for (const test of priority) {
      const found = zhVoices.find(test);
      if (found) return found;
    }
    return zhVoices[0];
  }

  function pickBestEnglishVoice() {
    const voices = getVoices();
    const enVoices = voices.filter(v => (v.lang || '').toLowerCase().startsWith('en'));
    if (enVoices.length === 0) return null;

    const priority = [
      (v) => /enhanced|premium|neural/i.test(v.name),
      (v) => /siri/i.test(v.name),
      (v) => /samantha|daniel|alex|google us english|jenny|aria/i.test(v.name),
      (v) => /en-us/i.test(v.lang)
    ];

    for (const test of priority) {
      const found = enVoices.find(test);
      if (found) return found;
    }
    return enVoices[0];
  }

  function getSelectedVoiceForLang(lang) {
    const voices = getVoices();
    const preferred = settings.selectedVoice;

    // 当开启自动中英切音且句子为英文时，自动切最佳英文语音
    if (settings.autoDetectLanguage && lang === 'en') {
      if (preferred && preferred !== 'auto') {
        const chosen = voices.find(v => v.name === preferred);
        if (chosen && (chosen.lang || '').toLowerCase().startsWith('en')) {
          return chosen;
        }
      }
      const bestEn = pickBestEnglishVoice();
      if (bestEn) return bestEn;
    }

    if (preferred && preferred !== 'auto') {
      const found = voices.find(v => v.name === preferred);
      if (found) return found;
    }

    return pickBestChineseVoice() || voices[0] || null;
  }

  // ========== DOM 辅助与深色背景检测 ==========

  function isOwnUiElement(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    return (
      el.id === '__tts_reader_overlay' ||
      el.id === '__tts_reader_ui_host' ||
      el.id === '__tts_reader_indicator' ||
      el.id === '__tts_reader_pick_banner'
    );
  }

  function isElementVisible(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
    const style = window.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) {
      return false;
    }
    return true;
  }

  function isNoisyElement(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (isOwnUiElement(el)) return true;
    if (IGNORED_TAGS.has(el.tagName)) return true;
    const idAndClass = `${el.id || ''} ${typeof el.className === 'string' ? el.className : ''}`;
    if (idAndClass.trim() && NOISY_CLASS_ID_RE.test(idAndClass) && !POSITIVE_CLASS_ID_RE.test(idAndClass)) {
      return true;
    }
    return false;
  }

  function isEditableTarget(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (el.isContentEditable) return true;
    return Boolean(el.closest && el.closest('[contenteditable="true"]'));
  }

  function getClosestBlock(node, root) {
    let cur = node && node.nodeType === Node.ELEMENT_NODE ? node : node && node.parentElement;
    while (cur && cur !== root) {
      if (BLOCK_TAGS.has(cur.tagName)) return cur;
      cur = cur.parentElement;
    }
    return root;
  }

  function getAncestorSet(node, root) {
    const set = new Set();
    let cur = node;
    while (cur && cur !== root) {
      set.add(cur);
      cur = cur.parentNode;
    }
    if (root) set.add(root);
    return set;
  }

  function parseRgba(colorStr) {
    if (!colorStr || colorStr === 'transparent') return null;
    const m = colorStr.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s\/]+([\d.]+))?\s*\)/i);
    if (!m) return null;
    const a = m[4] !== undefined ? parseFloat(m[4]) : 1;
    if (a < 0.15) return null;
    return { r: parseFloat(m[1]), g: parseFloat(m[2]), b: parseFloat(m[3]), a };
  }

  function detectDarkSurface(el) {
    let cur = el && el.nodeType === Node.ELEMENT_NODE ? el : (el && el.parentElement) || document.body;
    while (cur && cur.nodeType === Node.ELEMENT_NODE) {
      const bg = parseRgba(window.getComputedStyle(cur).backgroundColor);
      if (bg) {
        const luminance = (0.299 * bg.r + 0.587 * bg.g + 0.114 * bg.b) / 255;
        return luminance < 0.45;
      }
      cur = cur.parentElement;
    }
    const htmlBg = parseRgba(window.getComputedStyle(document.documentElement).backgroundColor);
    if (htmlBg) {
      const luminance = (0.299 * htmlBg.r + 0.587 * htmlBg.g + 0.114 * htmlBg.b) / 255;
      return luminance < 0.45;
    }
    // 也检查正文文字颜色是否偏亮（暗色模式常见亮白文字）
    if (el && el.nodeType === Node.ELEMENT_NODE) {
      const fg = parseRgba(window.getComputedStyle(el).color);
      if (fg) {
        const fgLum = (0.299 * fg.r + 0.587 * fg.g + 0.114 * fg.b) / 255;
        if (fgLum > 0.72) return true;
      }
    }
    return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  }

  // ========== 智能正文识别与带 DOM 映射提取 ==========

  function scoreCandidate(el) {
    if (!isElementVisible(el) || isNoisyElement(el)) return -1;

    const rawText = (el.innerText || '').trim();
    if (rawText.length < 120) return -1;

    const blocks = el.querySelectorAll('p, h1, h2, h3, h4, li, blockquote');
    let blockTextLen = 0;
    let punctCount = 0;
    let substantialParagraphs = 0;

    if (blocks.length > 0) {
      blocks.forEach(b => {
        if (!isElementVisible(b) || isNoisyElement(b)) return;
        if (b.closest('pre')) return;
        const t = (b.innerText || '').trim();
        if (t.length >= 10) {
          blockTextLen += t.length;
          if (b.tagName === 'P' && t.length >= 30) substantialParagraphs++;
          const matches = t.match(/[。！？，；,.!?]/g);
          if (matches) punctCount += matches.length;
        }
      });
    }

    const effectiveLen = blockTextLen > 80 ? blockTextLen : rawText.length;
    if (effectiveLen < 120) return -1;

    let linkLen = 0;
    el.querySelectorAll('a').forEach(a => {
      if (isElementVisible(a)) {
        linkLen += (a.innerText || '').trim().length;
      }
    });
    const linkDensity = rawText.length > 0 ? Math.min(1, linkLen / rawText.length) : 0;

    let score = effectiveLen + punctCount * 16 + substantialParagraphs * 40;

    if (el.tagName === 'ARTICLE') score += 320;
    if (el.tagName === 'MAIN' || el.getAttribute('role') === 'main') score += 220;

    const idAndClass = `${el.id || ''} ${typeof el.className === 'string' ? el.className : ''}`;
    if (POSITIVE_CLASS_ID_RE.test(idAndClass)) score += 160;

    if (linkDensity > 0.45) {
      score *= 0.2;
    } else {
      score *= (1 - linkDensity * 0.75);
    }

    return score;
  }

  function findMainContentElement() {
    for (const selector of KNOWN_ARTICLE_SELECTORS) {
      const el = document.querySelector(selector);
      if (el && isElementVisible(el)) {
        const text = (el.innerText || '').trim();
        if (text.length >= 120) return el;
      }
    }

    const candidates = Array.from(
      document.querySelectorAll('article, main, [role="main"], section, div')
    );

    let bestEl = null;
    let bestScore = -1;

    for (const el of candidates) {
      if (el === document.body || el === document.documentElement) continue;
      const score = scoreCandidate(el);
      if (score > bestScore) {
        bestScore = score;
        bestEl = el;
      }
    }

    if (bestEl) {
      const bestTextLen = (bestEl.innerText || '').trim().length;
      const innerCandidates = bestEl.querySelectorAll('article, main, section, div');
      for (const child of innerCandidates) {
        if (!isElementVisible(child) || isNoisyElement(child)) continue;
        const childLen = (child.innerText || '').trim().length;
        if (childLen >= bestTextLen * 0.8 && childLen >= 120) {
          const childScore = scoreCandidate(child);
          if (childScore >= bestScore * 0.9) {
            bestEl = child;
            bestScore = childScore;
          }
        }
      }
    }

    return bestEl || document.body;
  }

  function findArticleTitleElement(mainEl) {
    const titleSelectors = [
      '#activity-name',
      'article h1',
      'main h1',
      'h1.title',
      'h1[class*="title"]',
      'h1'
    ];

    for (const selector of titleSelectors) {
      const h = document.querySelector(selector);
      if (h && isElementVisible(h)) {
        const text = (h.innerText || '').trim();
        if (text.length >= 2 && text.length <= 120) {
          if (mainEl && mainEl.contains(h)) return null;
          return h;
        }
      }
    }
    return null;
  }

  function detectCodeBlockLanguage(preEl) {
    if (!preEl) return '';
    const target = preEl.querySelector('code') || preEl;
    const cls = `${preEl.className || ''} ${target.className || ''}`;
    const m = cls.match(/(?:language-|lang-)([a-zA-Z0-9+#_-]+)/i);
    if (!m) return '';
    const langMap = {
      js: 'JavaScript',
      javascript: 'JavaScript',
      ts: 'TypeScript',
      typescript: 'TypeScript',
      py: 'Python',
      python: 'Python',
      sh: 'Shell',
      bash: 'Bash',
      zsh: 'Shell',
      json: 'JSON',
      html: 'HTML',
      css: 'CSS',
      sql: 'SQL',
      go: 'Go',
      rust: 'Rust',
      java: 'Java',
      cpp: 'C++',
      c: 'C'
    };
    const key = m[1].toLowerCase();
    return langMap[key] || m[1];
  }

  function appendNormalizedNodeText(builder, node, fromOffset, toOffset) {
    const raw = node.nodeValue || '';
    const end = Math.min(raw.length, toOffset);
    let i = Math.max(0, fromOffset);

    while (i < end && /\s/.test(raw[i])) i++;
    let j = end;
    while (j > i && /\s/.test(raw[j - 1])) j--;
    if (i >= j) return false;

    let pos = i;
    while (pos < j) {
      if (/\s/.test(raw[pos])) {
        const wsStart = pos;
        while (pos < j && /\s/.test(raw[pos])) pos++;
        const textStart = builder.text.length;
        builder.text += ' ';
        builder.runs.push({
          textStart,
          textEnd: textStart + 1,
          node,
          nodeStart: wsStart,
          nodeEnd: pos,
          collapsed: true
        });
      } else {
        const runStart = pos;
        while (pos < j && !/\s/.test(raw[pos])) pos++;
        const slice = raw.slice(runStart, pos);
        const textStart = builder.text.length;
        builder.text += slice;
        builder.runs.push({
          textStart,
          textEnd: textStart + slice.length,
          node,
          nodeStart: runStart,
          nodeEnd: pos,
          collapsed: false
        });
      }
    }
    return true;
  }

  function hasNonWhitespaceInSlice(raw, fromOffset, toOffset) {
    const end = Math.min(raw.length, toOffset);
    for (let i = Math.max(0, fromOffset); i < end; i++) {
      if (!/\s/.test(raw[i])) return true;
    }
    return false;
  }

  function findFirstTextNodeInOrAfter(el, container) {
    const innerWalker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let n = innerWalker.nextNode();
    while (n) {
      if (n.nodeValue && n.nodeValue.trim()) return n;
      n = innerWalker.nextNode();
    }
    const containerWalker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let cn = containerWalker.nextNode();
    while (cn) {
      if (cn.nodeValue && cn.nodeValue.trim()) {
        const pos = el.compareDocumentPosition(cn);
        if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return cn;
      }
      cn = containerWalker.nextNode();
    }
    return null;
  }

  function adjustOffsetToWordStart(str, offset) {
    if (!str || offset <= 0) return 0;
    if (offset >= str.length) return Math.max(0, str.length - 1);
    let i = offset;
    while (i > 0 && /[A-Za-z0-9]/.test(str[i - 1]) && /[A-Za-z0-9]/.test(str[i])) {
      i--;
    }
    return i;
  }

  function extractReadableDoc(container, startPoint = null) {
    if (!container) return { text: '', runs: [], codeNotices: [] };

    const allowedAncestors = startPoint && startPoint.node
      ? getAncestorSet(startPoint.node, container)
      : null;

    let startTextNode = null;
    let startOffset = 0;

    if (startPoint && startPoint.node) {
      if (startPoint.node.nodeType === Node.TEXT_NODE) {
        startTextNode = startPoint.node;
        startOffset = Math.max(0, startPoint.offset || 0);
      } else if (startPoint.node.nodeType === Node.ELEMENT_NODE) {
        startTextNode = findFirstTextNodeInOrAfter(startPoint.node, container);
        startOffset = 0;
      }
    }

    const walker = document.createTreeWalker(
      container,
      NodeFilter.SHOW_TEXT,
      {
        acceptNode(node) {
          if (!node.nodeValue || !node.nodeValue.trim()) {
            return NodeFilter.FILTER_REJECT;
          }
          let cur = node.parentElement;
          while (cur && cur !== container) {
            if (isOwnUiElement(cur)) return NodeFilter.FILTER_REJECT;
            if (!isElementVisible(cur)) return NodeFilter.FILTER_REJECT;
            const inUserClickChain = allowedAncestors && allowedAncestors.has(cur);
            if (!inUserClickChain && isNoisyElement(cur)) {
              return NodeFilter.FILTER_REJECT;
            }
            cur = cur.parentElement;
          }
          return NodeFilter.FILTER_ACCEPT;
        }
      }
    );

    const builder = { text: '', runs: [], codeNotices: [] };
    const handledPreBlocks = new Set();
    let started = !startTextNode;
    let lastBlock = null;
    let current = walker.nextNode();

    while (current) {
      if (!started) {
        if (current === startTextNode) {
          started = true;
          const adjustedOffset = adjustOffsetToWordStart(current.nodeValue, startOffset);
          if (appendNormalizedNodeText(builder, current, adjustedOffset, current.nodeValue.length)) {
            lastBlock = getClosestBlock(current, container);
          }
          current = walker.nextNode();
          continue;
        }
        const pos = startTextNode.compareDocumentPosition(current);
        if (pos & Node.DOCUMENT_POSITION_FOLLOWING) {
          started = true;
        } else {
          current = walker.nextNode();
          continue;
        }
      }

      // 代码块听觉清洗：根据配置跳过或生成单句提示（保留代码块首行 DOM 映射以便光标定位）
      const preAncestor = current.parentElement && current.parentElement.closest
        ? current.parentElement.closest('pre')
        : null;
      const userExplicitlyInPre = preAncestor && allowedAncestors && allowedAncestors.has(preAncestor);

      if (preAncestor && !userExplicitlyInPre && settings.codeBlockMode !== 'read') {
        if (settings.codeBlockMode === 'skip') {
          current = walker.nextNode();
          continue;
        }
        if (settings.codeBlockMode === 'announce') {
          if (!handledPreBlocks.has(preAncestor)) {
            handledPreBlocks.add(preAncestor);
            const raw = current.nodeValue || '';
            const firstLineEnd = Math.min(raw.length, raw.indexOf('\n') > 0 ? raw.indexOf('\n') : 60);
            if (hasNonWhitespaceInSlice(raw, 0, firstLineEnd)) {
              if (builder.text.length > 0 && !builder.text.endsWith('\n')) {
                builder.text += '\n';
              }
              const noticeStart = builder.text.length;
              const codeLang = detectCodeBlockLanguage(preAncestor);
              const spokenNotice = codeLang
                ? `此处有一段 ${codeLang} 代码，已跳过。`
                : '此处有一段代码，已跳过。';
              builder.text += spokenNotice;
              const noticeEnd = builder.text.length;

              let nonWsStart = 0;
              while (nonWsStart < firstLineEnd && /\s/.test(raw[nonWsStart])) nonWsStart++;
              let nonWsEnd = firstLineEnd;
              while (nonWsEnd > nonWsStart && /\s/.test(raw[nonWsEnd - 1])) nonWsEnd--;

              builder.runs.push({
                textStart: noticeStart,
                textEnd: noticeEnd,
                node: current,
                nodeStart: nonWsStart,
                nodeEnd: Math.max(nonWsStart + 1, nonWsEnd),
                collapsed: true,
                isCodeNotice: true
              });
              builder.codeNotices.push({
                textStart: noticeStart,
                textEnd: noticeEnd,
                spokenText: spokenNotice
              });
              lastBlock = preAncestor;
            }
          }
          current = walker.nextNode();
          continue;
        }
      }

      const raw = current.nodeValue || '';
      if (hasNonWhitespaceInSlice(raw, 0, raw.length)) {
        const block = getClosestBlock(current, container);
        if (lastBlock && block !== lastBlock) {
          builder.text += '\n';
        } else if (builder.text.length > 0 && !builder.text.endsWith('\n')) {
          builder.text += ' ';
        }
        appendNormalizedNodeText(builder, current, 0, raw.length);
        lastBlock = block;
      }
      current = walker.nextNode();
    }

    return builder;
  }

  function concatDocsWithNewline(firstDoc, secondDoc) {
    if (!firstDoc || !firstDoc.text) return secondDoc || { text: '', runs: [], codeNotices: [] };
    if (!secondDoc || !secondDoc.text) return firstDoc;

    const shift = firstDoc.text.length + 1;
    const mergedRuns = firstDoc.runs.slice();
    for (const run of secondDoc.runs) {
      mergedRuns.push({
        ...run,
        textStart: run.textStart + shift,
        textEnd: run.textEnd + shift
      });
    }
    const mergedNotices = (firstDoc.codeNotices || []).slice();
    for (const n of (secondDoc.codeNotices || [])) {
      mergedNotices.push({
        ...n,
        textStart: n.textStart + shift,
        textEnd: n.textEnd + shift
      });
    }
    return {
      text: `${firstDoc.text}\n${secondDoc.text}`,
      runs: mergedRuns,
      codeNotices: mergedNotices
    };
  }

  // ========== X (Twitter) 贴文正文识别、分段与快捷复制 ==========

  function isXSite() {
    if (window.__ttsForceXMode) return true;
    const host = (window.location && window.location.hostname) || '';
    return /(^|\.)(x\.com|twitter\.com)$/i.test(host);
  }

  function getXStatusIdFromUrl() {
    const pathname = (window.location && window.location.pathname) || '';
    const m = pathname.match(/\/(?:status|article)\/(\d+)/i);
    return m ? m[1] : '';
  }

  function getDirectTweetTextElements(tweetArticle) {
    if (!tweetArticle) return [];
    const all = Array.from(tweetArticle.querySelectorAll('[data-testid="tweetText"]'))
      .filter(el => isElementVisible(el));
    if (all.length <= 1) return all;
    // 排除嵌套引用贴文（Quote Tweet）内的 tweetText，保留主贴文本身
    const primary = all.filter((el) => {
      let cur = el.parentElement;
      while (cur && cur !== tweetArticle) {
        if (cur.getAttribute('role') === 'link' || cur.getAttribute('data-testid') === 'quoteTweet') {
          return false;
        }
        cur = cur.parentElement;
      }
      return true;
    });
    return primary.length > 0 ? primary : [all[0]];
  }

  function findFocalXPost(startPoint = null) {
    if (!isXSite()) return null;

    const primaryRoot = document.querySelector('[data-testid="primaryColumn"]') || document;
    const statusId = getXStatusIdFromUrl();

    // 1. 优先识别页面中的主贴文（按 statusId 或长文章视图定位）
    let pageFocalArticle = null;
    const articleView = primaryRoot.querySelector('[data-testid="twitterArticleReadView"]');
    if (articleView && isElementVisible(articleView)) {
      pageFocalArticle = articleView.closest('article[data-testid="tweet"]') || articleView;
    }

    const visibleTweets = Array.from(primaryRoot.querySelectorAll('article[data-testid="tweet"]'))
      .filter(el => isElementVisible(el));

    if (!pageFocalArticle && statusId && visibleTweets.length > 0) {
      // 优先匹配带时间戳链接或分析链接的主贴文
      pageFocalArticle = visibleTweets.find((t) =>
        Boolean(t.querySelector(`a[href*="/status/${statusId}/analytics"], a[href*="/status/${statusId}"] time`))
      ) || visibleTweets.find((t) =>
        Boolean(t.querySelector(`a[href*="/status/${statusId}"]`))
      ) || null;
    }

    if (!pageFocalArticle && visibleTweets.length > 0) {
      pageFocalArticle = visibleTweets[0];
    }

    // 2. 若用户通过右键/点选指定了起读点
    if (startPoint && startPoint.node) {
      const startEl = startPoint.node.nodeType === Node.ELEMENT_NODE
        ? startPoint.node
        : startPoint.node.parentElement;
      const clickedArticle = startEl && startEl.closest
        ? startEl.closest('article[data-testid="tweet"], [data-testid="twitterArticleReadView"]')
        : null;

      if (clickedArticle) {
        // 详情页中，若用户点击在主贴文下方的评论区，则直接正常往下读，不再触发“正文结束暂停”
        const isBelowPageFocal = Boolean(
          statusId &&
          pageFocalArticle &&
          clickedArticle !== pageFocalArticle &&
          !pageFocalArticle.contains(clickedArticle) &&
          (pageFocalArticle.compareDocumentPosition(clickedArticle) & Node.DOCUMENT_POSITION_FOLLOWING)
        );
        return {
          container: clickedArticle,
          isReplyStart: isBelowPageFocal,
          primaryRoot
        };
      }
    }

    if (!pageFocalArticle) return null;
    return {
      container: pageFocalArticle,
      isReplyStart: false,
      primaryRoot
    };
  }

  function extractCleanNodeTextWithEmoji(root) {
    if (!root) return '';
    let out = '';

    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === Node.TEXT_NODE) {
        out += node.nodeValue || '';
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      if (isOwnUiElement(node) || !isElementVisible(node)) return;

      const tag = node.tagName;
      if (tag === 'BR') {
        out += '\n';
        return;
      }
      if (tag === 'IMG') {
        const alt = node.getAttribute('alt');
        if (alt) out += alt;
        return;
      }
      if (IGNORED_TAGS.has(tag)) return;

      const isBlock = BLOCK_TAGS.has(tag) && tag !== 'BR';
      if (isBlock && out.length > 0 && !out.endsWith('\n')) {
        out += '\n';
      }
      for (let i = 0; i < node.childNodes.length; i++) {
        walk(node.childNodes[i]);
      }
      if (isBlock && out.length > 0 && !out.endsWith('\n')) {
        out += '\n';
      }
    };

    walk(root);
    return out
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n[ \t]+/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function extractXPostBodyText(point = null) {
    const focal = findFocalXPost(point);
    if (!focal || !focal.container) return '';

    const container = focal.container;
    // 1. X 长文章（X Articles）
    const richView = container.matches('[data-testid="twitterArticleRichTextView"]')
      ? container
      : container.querySelector('[data-testid="twitterArticleRichTextView"]');

    if (richView && isElementVisible(richView)) {
      const titleEl = container.querySelector('[data-testid="twitter-article-title"]') ||
        document.querySelector('[data-testid="twitter-article-title"]');
      const title = titleEl && isElementVisible(titleEl) ? extractCleanNodeTextWithEmoji(titleEl) : '';
      const body = extractCleanNodeTextWithEmoji(richView);
      if (title && body && !body.startsWith(title)) {
        return `${title}\n\n${body}`;
      }
      return body || title;
    }

    // 2. 标准 X 贴文
    const tweetTexts = getDirectTweetTextElements(container);
    if (tweetTexts.length > 0) {
      return tweetTexts
        .map(el => extractCleanNodeTextWithEmoji(el))
        .filter(Boolean)
        .join('\n\n')
        .trim();
    }

    return '';
  }

  async function copyTextToClipboard(text) {
    if (!text) return false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_) {}
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-9999px';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return Boolean(ok);
    } catch (_) {
      return false;
    }
  }

  async function copyXPostBody(point = null) {
    const text = extractXPostBodyText(point);
    if (!text) {
      showTransientNotice('未检测到可复制的 X 贴文正文');
      return { ok: false, error: '未检测到可复制的 X 贴文正文' };
    }
    const ok = await copyTextToClipboard(text);
    if (ok) {
      showTransientNotice(`✅ 已复制 X 贴文正文（${text.length} 字）`);
      return { ok: true, length: text.length, preview: text.slice(0, 60) };
    }
    showTransientNotice('复制失败，请检查页面剪贴板权限');
    return { ok: false, error: '剪贴板写入失败' };
  }

  function extractSingleXTweetDoc(tweetEl, startPoint = null) {
    if (!tweetEl) return { text: '', runs: [], codeNotices: [] };

    const richView = tweetEl.matches('[data-testid="twitterArticleRichTextView"]')
      ? tweetEl
      : tweetEl.querySelector('[data-testid="twitterArticleRichTextView"]');

    if (richView && isElementVisible(richView)) {
      const titleEl = tweetEl.querySelector('[data-testid="twitter-article-title"]') ||
        document.querySelector('[data-testid="twitter-article-title"]');
      const hasStart = Boolean(startPoint && startPoint.node);
      const startInTitle = hasStart && titleEl && titleEl.contains(startPoint.node);
      const startInBody = hasStart && richView.contains(startPoint.node);

      let titleDoc = { text: '', runs: [], codeNotices: [] };
      if (titleEl && isElementVisible(titleEl) && (!hasStart || startInTitle)) {
        titleDoc = extractReadableDoc(titleEl, startInTitle ? startPoint : null);
      }
      const bodyDoc = extractReadableDoc(richView, startInBody ? startPoint : null);
      return concatDocsWithNewline(titleDoc, bodyDoc);
    }

    const tweetTexts = getDirectTweetTextElements(tweetEl);
    if (tweetTexts.length > 0) {
      let combined = { text: '', runs: [], codeNotices: [] };
      let started = !(startPoint && startPoint.node);
      for (const tt of tweetTexts) {
        if (!started) {
          if (tt.contains(startPoint.node)) {
            started = true;
            combined = concatDocsWithNewline(combined, extractReadableDoc(tt, startPoint));
          } else if (startPoint.node.compareDocumentPosition(tt) & Node.DOCUMENT_POSITION_FOLLOWING) {
            started = true;
            combined = concatDocsWithNewline(combined, extractReadableDoc(tt, null));
          }
        } else {
          combined = concatDocsWithNewline(combined, extractReadableDoc(tt, null));
        }
      }
      if (combined.text) return combined;
    }

    return extractReadableDoc(tweetEl, startPoint);
  }

  // 提取 X 贴文的正文与下方评论区，用于在正文结束后自动暂停等待用户确认
  function extractXPostReadingPlan(startPoint = null) {
    const focal = findFocalXPost(startPoint);
    if (!focal || !focal.container) return null;

    const bodyDoc = extractSingleXTweetDoc(focal.container, startPoint);
    if (!bodyDoc || !bodyDoc.text) return null;

    const allTweets = Array.from(focal.primaryRoot.querySelectorAll('article[data-testid="tweet"]'))
      .filter(el => isElementVisible(el));

    let belowDoc = { text: '', runs: [], codeNotices: [] };
    for (const t of allTweets) {
      if (t === focal.container || focal.container.contains(t)) continue;
      if (focal.container.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_FOLLOWING) {
        const replyDoc = extractSingleXTweetDoc(t, null);
        if (replyDoc && replyDoc.text) {
          belowDoc = concatDocsWithNewline(belowDoc, replyDoc);
        }
      }
    }

    return {
      bodyDoc,
      belowDoc,
      shouldPauseAfterBody: !focal.isReplyStart && Boolean(belowDoc.text)
    };
  }

  function extractArticleDoc() {
    const mainEl = findMainContentElement();
    const bodyDoc = extractReadableDoc(mainEl);
    const titleEl = findArticleTitleElement(mainEl);

    if (titleEl) {
      const titleDoc = extractReadableDoc(titleEl);
      if (titleDoc.text && !bodyDoc.text.startsWith(titleDoc.text)) {
        return concatDocsWithNewline(titleDoc, bodyDoc);
      }
    }
    return bodyDoc;
  }

  function extractDocFromPoint(point) {
    if (!point || !point.node) return { text: '', runs: [], codeNotices: [] };

    const mainEl = findMainContentElement();
    if (mainEl && mainEl.contains(point.node)) {
      const doc = extractReadableDoc(mainEl, point);
      if (doc.text) return doc;
    }
    return extractReadableDoc(document.body, point);
  }

  function getRangeIntersectionWithTextNode(range, textNode) {
    const len = textNode.nodeValue ? textNode.nodeValue.length : 0;
    if (len === 0) return null;

    const nodeRange = document.createRange();
    nodeRange.selectNodeContents(textNode);

    if (range.compareBoundaryPoints(Range.START_TO_END, nodeRange) <= 0) return null;
    if (range.compareBoundaryPoints(Range.END_TO_START, nodeRange) >= 0) return null;

    const fromOffset = textNode === range.startContainer ? range.startOffset : 0;
    const toOffset = textNode === range.endContainer ? range.endOffset : len;
    if (fromOffset >= toOffset) return null;
    return { fromOffset, toOffset };
  }

  function extractSelectionDoc() {
    const sel = window.getSelection();
    if (!sel) return { text: '', runs: [], codeNotices: [] };

    const fallbackText = sel.toString().trim();
    if (sel.rangeCount === 0 || sel.isCollapsed) {
      return { text: fallbackText, runs: [], codeNotices: [] };
    }

    const builder = { text: '', runs: [], codeNotices: [] };
    let lastBlock = null;

    for (let r = 0; r < sel.rangeCount; r++) {
      const range = sel.getRangeAt(r);
      if (!range || range.collapsed) continue;

      const ancestor = range.commonAncestorContainer;
      if (ancestor.nodeType === Node.TEXT_NODE) {
        const raw = ancestor.nodeValue || '';
        if (hasNonWhitespaceInSlice(raw, range.startOffset, range.endOffset)) {
          const block = getClosestBlock(ancestor, document.body);
          if (lastBlock && block !== lastBlock) {
            builder.text += '\n';
          } else if (builder.text.length > 0 && !builder.text.endsWith('\n')) {
            builder.text += ' ';
          }
          appendNormalizedNodeText(builder, ancestor, range.startOffset, range.endOffset);
          lastBlock = block;
        }
        continue;
      }

      const walker = document.createTreeWalker(
        ancestor,
        NodeFilter.SHOW_TEXT,
        {
          acceptNode(node) {
            if (!node.nodeValue || !node.nodeValue.trim()) {
              return NodeFilter.FILTER_REJECT;
            }
            let cur = node.parentElement;
            while (cur && cur !== document.documentElement) {
              if (isOwnUiElement(cur)) return NodeFilter.FILTER_REJECT;
              if (!isElementVisible(cur)) return NodeFilter.FILTER_REJECT;
              cur = cur.parentElement;
            }
            return NodeFilter.FILTER_ACCEPT;
          }
        }
      );

      let current = walker.nextNode();
      while (current) {
        let span = null;
        try {
          span = getRangeIntersectionWithTextNode(range, current);
        } catch (_) {
          span = null;
        }
        if (span && hasNonWhitespaceInSlice(current.nodeValue || '', span.fromOffset, span.toOffset)) {
          const block = getClosestBlock(current, document.body);
          if (lastBlock && block !== lastBlock) {
            builder.text += '\n';
          } else if (builder.text.length > 0 && !builder.text.endsWith('\n')) {
            builder.text += ' ';
          }
          appendNormalizedNodeText(builder, current, span.fromOffset, span.toOffset);
          lastBlock = block;
        }
        current = walker.nextNode();
      }
    }

    if (builder.text) return builder;
    return { text: fallbackText, runs: [], codeNotices: [] };
  }

  // ========== 光标定位辅助 ==========

  function getCaretPoint(clientX, clientY) {
    if (typeof document.caretPositionFromPoint === 'function') {
      const pos = document.caretPositionFromPoint(clientX, clientY);
      if (pos && pos.offsetNode) {
        return { node: pos.offsetNode, offset: pos.offset || 0 };
      }
    }
    if (typeof document.caretRangeFromPoint === 'function') {
      const range = document.caretRangeFromPoint(clientX, clientY);
      if (range && range.startContainer) {
        return { node: range.startContainer, offset: range.startOffset || 0 };
      }
    }
    const el = document.elementFromPoint(clientX, clientY);
    if (el) {
      return { node: el, offset: 0 };
    }
    return null;
  }

  function findSentenceAndOffsetByPoint(point) {
    if (!point || !point.node || sentences.length === 0) return null;

    // 1. 精确匹配到 Text 节点与偏移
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
            const spokenIdx = mapDisplayIndexToSpoken(s, displayIdx);
            return { sentenceIndex: i, spokenOffset: spokenIdx };
          }
        }
      }
      // 同节点内最近 run
      for (let i = 0; i < sentences.length; i++) {
        const s = sentences[i];
        if (s.runs && s.runs.some(r => r.node === point.node)) {
          return { sentenceIndex: i, spokenOffset: 0 };
        }
      }
    }

    // 2. 点击的是元素节点时，匹配其包含的第一个句子
    if (point.node.nodeType === Node.ELEMENT_NODE) {
      for (let i = 0; i < sentences.length; i++) {
        const s = sentences[i];
        if (s.runs && s.runs.some(r => r.node && point.node.contains(r.node))) {
          return { sentenceIndex: i, spokenOffset: 0 };
        }
      }
    }

    return null;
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

  // ========== Shadow DOM 悬浮 UI（灵动岛、划词气泡、点选提示、断点续听、轻提示） ==========

  const SHADOW_STYLES = `
    :host {
      all: initial;
      position: fixed;
      inset: 0;
      z-index: 2147483647;
      pointer-events: none;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    * {
      box-sizing: border-box;
    }
    .capsule {
      position: fixed;
      bottom: 20px;
      left: 50%;
      transform: translateX(-50%);
      pointer-events: auto;
      display: flex;
      flex-direction: column;
      gap: 6px;
      width: min(596px, calc(100vw - 24px));
      padding: 10px 14px;
      border-radius: 16px;
      background: rgba(255, 255, 255, 0.92);
      color: #111827;
      border: 1px solid rgba(15, 23, 42, 0.10);
      box-shadow: 0 12px 32px rgba(15, 23, 42, 0.16), 0 2px 8px rgba(15, 23, 42, 0.08);
      backdrop-filter: blur(16px);
      -webkit-backdrop-filter: blur(16px);
      user-select: none;
      font-size: 13px;
    }
    button:focus {
      outline: none;
    }
    button:focus-visible {
      outline: 2px solid #1a73e8;
      outline-offset: 2px;
    }
    .capsule.dark {
      background: rgba(24, 28, 38, 0.92);
      color: #f1f5f9;
      border-color: rgba(255, 255, 255, 0.12);
      box-shadow: 0 12px 36px rgba(0, 0, 0, 0.45);
    }
    .capsule.collapsed {
      width: auto;
      padding: 8px 12px;
      border-radius: 999px;
      flex-direction: row;
      align-items: center;
      gap: 8px;
      cursor: pointer;
    }
    .capsule.custom-pos {
      bottom: auto;
      transform: none;
    }
    .cap-top {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }
    .drag-handle {
      cursor: grab;
      color: #94a3b8;
      padding: 2px 3px;
      font-size: 14px;
      line-height: 1;
      flex-shrink: 0;
    }
    .drag-handle:active {
      cursor: grabbing;
    }
    .cap-controls {
      display: flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }
    .icon-btn {
      appearance: none;
      border: none;
      background: transparent;
      color: inherit;
      width: 28px;
      height: 28px;
      border-radius: 8px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      font-size: 13px;
      transition: background 0.15s ease, color 0.15s ease;
    }
    .icon-btn:hover {
      background: rgba(15, 23, 42, 0.08);
    }
    .capsule.dark .icon-btn:hover {
      background: rgba(255, 255, 255, 0.12);
    }
    .icon-btn.primary {
      background: #1a73e8;
      color: #fff;
      width: 30px;
      height: 30px;
      border-radius: 50%;
    }
    .icon-btn.primary:hover {
      background: #1557b0;
    }
    .icon-btn.paused-primary {
      background: #d97706;
      color: #fff;
    }
    .icon-btn.active {
      background: rgba(26, 115, 232, 0.16);
      color: #1a73e8;
    }
    .capsule.dark .icon-btn.active {
      background: rgba(96, 165, 250, 0.24);
      color: #93c5fd;
    }
    .pill-btn {
      appearance: none;
      border: 1px solid rgba(15, 23, 42, 0.14);
      background: rgba(15, 23, 42, 0.04);
      color: inherit;
      height: 24px;
      padding: 0 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
      transition: background 0.15s ease;
    }
    .capsule.dark .pill-btn {
      border-color: rgba(255, 255, 255, 0.18);
      background: rgba(255, 255, 255, 0.08);
    }
    .pill-btn:hover {
      background: rgba(26, 115, 232, 0.14);
      border-color: rgba(26, 115, 232, 0.45);
    }
    .pill-btn.ai-active {
      background: rgba(124, 58, 237, 0.14);
      color: #7c3aed;
      border-color: rgba(124, 58, 237, 0.35);
    }
    .capsule.dark .pill-btn.ai-active {
      background: rgba(167, 139, 250, 0.22);
      color: #c4b5fd;
    }

    /* 双向倍速步进胶囊 + 上弹精调面板 */
    .rate-wrap {
      position: relative;
      display: inline-flex;
      align-items: center;
    }
    .rate-stepper {
      display: inline-flex;
      align-items: center;
      height: 24px;
      border-radius: 999px;
      border: 1px solid rgba(15, 23, 42, 0.14);
      background: rgba(15, 23, 42, 0.04);
      overflow: hidden;
    }
    .capsule.dark .rate-stepper {
      border-color: rgba(255, 255, 255, 0.18);
      background: rgba(255, 255, 255, 0.08);
    }
    .rate-step-btn,
    .rate-val-btn {
      appearance: none;
      border: none;
      background: transparent;
      color: inherit;
      height: 100%;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      transition: background 0.12s ease, color 0.12s ease;
    }
    .rate-step-btn {
      width: 20px;
      font-size: 13px;
      font-weight: 600;
      line-height: 1;
    }
    .rate-step-btn:hover:not(:disabled),
    .rate-val-btn:hover {
      background: rgba(26, 115, 232, 0.14);
      color: #1a73e8;
    }
    .capsule.dark .rate-step-btn:hover:not(:disabled),
    .capsule.dark .rate-val-btn:hover {
      background: rgba(96, 165, 250, 0.22);
      color: #93c5fd;
    }
    .rate-step-btn:disabled {
      opacity: 0.32;
      cursor: not-allowed;
    }
    .rate-val-btn {
      padding: 0 5px;
      min-width: 40px;
      font-size: 11px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      border-left: 1px solid rgba(15, 23, 42, 0.09);
      border-right: 1px solid rgba(15, 23, 42, 0.09);
    }
    .capsule.dark .rate-val-btn {
      border-color: rgba(255, 255, 255, 0.12);
    }
    .rate-val-btn.open {
      background: rgba(26, 115, 232, 0.14);
      color: #1a73e8;
    }
    .capsule.dark .rate-val-btn.open {
      background: rgba(96, 165, 250, 0.24);
      color: #93c5fd;
    }
    .rate-popover {
      position: absolute;
      bottom: calc(100% + 10px);
      left: 50%;
      transform: translateX(-50%);
      width: 214px;
      padding: 10px;
      border-radius: 12px;
      background: rgba(255, 255, 255, 0.97);
      color: #111827;
      border: 1px solid rgba(15, 23, 42, 0.12);
      box-shadow: 0 10px 28px rgba(15, 23, 42, 0.18);
      backdrop-filter: blur(14px);
      -webkit-backdrop-filter: blur(14px);
      display: flex;
      flex-direction: column;
      gap: 8px;
      z-index: 2;
    }
    .rate-popover[hidden] {
      display: none;
    }
    .capsule.dark .rate-popover {
      background: rgba(24, 28, 38, 0.97);
      color: #f1f5f9;
      border-color: rgba(255, 255, 255, 0.14);
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.5);
    }
    .rate-pop-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 11px;
    }
    .rate-pop-title {
      font-weight: 600;
      opacity: 0.85;
    }
    .rate-reset-btn {
      appearance: none;
      border: 1px solid rgba(15, 23, 42, 0.14);
      background: transparent;
      color: inherit;
      font-size: 10.5px;
      padding: 2px 7px;
      border-radius: 999px;
      cursor: pointer;
    }
    .capsule.dark .rate-reset-btn {
      border-color: rgba(255, 255, 255, 0.18);
    }
    .rate-reset-btn:hover {
      border-color: #1a73e8;
      color: #1a73e8;
    }
    .rate-slider {
      width: 100%;
      height: 4px;
      accent-color: #1a73e8;
      cursor: pointer;
      margin: 2px 0;
    }
    .cap-text-wrap {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .cap-sentence {
      font-size: 12px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      opacity: 0.92;
    }
    .cap-meta {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      opacity: 0.68;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .cap-progress-row {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .progress-track {
      flex: 1;
      height: 5px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.10);
      cursor: pointer;
      position: relative;
      overflow: hidden;
    }
    .capsule.dark .progress-track {
      background: rgba(255, 255, 255, 0.14);
    }
    .progress-fill {
      height: 100%;
      width: 0%;
      border-radius: 999px;
      background: linear-gradient(90deg, #1a73e8, #3b82f6);
      transition: width 150ms ease-out;
    }
    .capsule.paused .progress-fill {
      background: #d97706;
    }
    .orb-dot {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      background: #1a73e8;
      box-shadow: 0 0 0 3px rgba(26, 115, 232, 0.22);
    }
    .capsule.paused .orb-dot {
      background: #d97706;
      box-shadow: 0 0 0 3px rgba(217, 119, 6, 0.22);
    }
    .orb-label {
      font-size: 12px;
      font-weight: 500;
      white-space: nowrap;
    }

    /* 划词迷你气泡 */
    .sel-bubble {
      position: fixed;
      pointer-events: auto;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 5px 11px;
      border-radius: 999px;
      background: #111827;
      color: #fff;
      font-size: 12px;
      font-weight: 500;
      border: 1px solid rgba(255, 255, 255, 0.14);
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.24);
      cursor: pointer;
      user-select: none;
      transition: transform 0.12s ease, background 0.12s ease;
    }
    .sel-bubble:hover {
      background: #1a73e8;
      transform: translateY(-1px);
    }

    /* 点选模式悬浮横幅 */
    .pick-banner {
      position: fixed;
      top: 14px;
      left: 50%;
      transform: translateX(-50%);
      pointer-events: auto;
      display: inline-flex;
      align-items: center;
      gap: 12px;
      padding: 8px 16px;
      border-radius: 999px;
      background: rgba(15, 118, 110, 0.96);
      color: #fff;
      font-size: 13px;
      box-shadow: 0 8px 24px rgba(15, 118, 110, 0.30);
    }
    .banner-btn {
      appearance: none;
      border: 1px solid rgba(255, 255, 255, 0.45);
      background: rgba(255, 255, 255, 0.16);
      color: #fff;
      border-radius: 999px;
      padding: 3px 10px;
      font-size: 12px;
      cursor: pointer;
    }
    .banner-btn:hover {
      background: rgba(255, 255, 255, 0.28);
    }

    /* 断点续听与轻提示 Toast */
    .toast {
      position: fixed;
      bottom: 20px;
      right: 20px;
      pointer-events: auto;
      display: inline-flex;
      align-items: center;
      gap: 10px;
      padding: 9px 14px;
      border-radius: 12px;
      background: rgba(17, 24, 39, 0.94);
      color: #f8fafc;
      font-size: 12px;
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.28);
      backdrop-filter: blur(10px);
    }
    .toast-center {
      right: auto;
      left: 50%;
      bottom: 84px;
      transform: translateX(-50%);
    }
    .toast-action {
      appearance: none;
      border: none;
      background: #1a73e8;
      color: #fff;
      border-radius: 8px;
      padding: 4px 10px;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
    }
    .toast-action:hover {
      background: #1557b0;
    }
    .toast-close {
      appearance: none;
      border: none;
      background: transparent;
      color: #94a3b8;
      cursor: pointer;
      font-size: 14px;
      padding: 0 2px;
    }
    .toast-close:hover {
      color: #fff;
    }

    /* X 贴文正文朗读完毕确认条 */
    .cap-confirm-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 7px 10px;
      border-radius: 10px;
      background: rgba(217, 119, 6, 0.12);
      border: 1px solid rgba(217, 119, 6, 0.30);
      font-size: 12px;
    }
    .cap-confirm-bar[hidden] {
      display: none;
    }
    .capsule.dark .cap-confirm-bar {
      background: rgba(217, 119, 6, 0.20);
      border-color: rgba(251, 191, 36, 0.35);
    }
    .cap-confirm-msg {
      font-weight: 500;
      color: #92400e;
    }
    .capsule.dark .cap-confirm-msg {
      color: #fde68a;
    }
    .cap-confirm-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }
    .confirm-primary-btn {
      appearance: none;
      border: none;
      background: #1a73e8;
      color: #fff;
      border-radius: 7px;
      padding: 4px 10px;
      font-size: 11.5px;
      font-weight: 500;
      cursor: pointer;
      white-space: nowrap;
    }
    .confirm-primary-btn:hover {
      background: #1557b0;
    }
    .confirm-stop-btn {
      appearance: none;
      border: 1px solid rgba(15, 23, 42, 0.16);
      background: transparent;
      color: inherit;
      border-radius: 7px;
      padding: 4px 9px;
      font-size: 11.5px;
      cursor: pointer;
      white-space: nowrap;
    }
    .capsule.dark .confirm-stop-btn {
      border-color: rgba(255, 255, 255, 0.22);
    }
    .confirm-stop-btn:hover {
      background: rgba(15, 23, 42, 0.06);
    }

    /* X 贴文页右下角快速复制悬浮按钮 */
    .x-copy-fab {
      position: fixed;
      right: 20px;
      bottom: 20px;
      pointer-events: auto;
      appearance: none;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 7px 12px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.94);
      color: #111827;
      border: 1px solid rgba(15, 23, 42, 0.14);
      box-shadow: 0 6px 20px rgba(15, 23, 42, 0.14);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      user-select: none;
      transition: transform 0.14s ease, border-color 0.14s ease, color 0.14s ease;
    }
    .x-copy-fab.dark {
      background: rgba(24, 28, 38, 0.92);
      color: #f1f5f9;
      border-color: rgba(255, 255, 255, 0.16);
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.42);
    }
    .x-copy-fab:hover {
      border-color: #1a73e8;
      color: #1a73e8;
      transform: translateY(-1px);
    }
    .x-copy-fab.dark:hover {
      border-color: #60a5fa;
      color: #93c5fd;
    }
  `;

  function ensureUiHost() {
    if (uiHost && uiHost.isConnected && uiShadow) return uiShadow;
    uiHost = document.getElementById('__tts_reader_ui_host');
    if (!uiHost) {
      uiHost = document.createElement('div');
      uiHost.id = '__tts_reader_ui_host';
      uiShadow = uiHost.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = SHADOW_STYLES;
      uiShadow.appendChild(style);
      (document.body || document.documentElement).appendChild(uiHost);
    } else {
      uiShadow = uiHost.shadowRoot;
    }
    return uiShadow;
  }

  function removeCapsule() {
    ratePopoverOpen = false;
    if (rateSliderDebounce) {
      clearTimeout(rateSliderDebounce);
      rateSliderDebounce = null;
    }
    if (capsuleEl && capsuleEl.parentNode) {
      capsuleEl.parentNode.removeChild(capsuleEl);
    }
    capsuleEl = null;
    updateXQuickCopyFab();
  }

  function removeXQuickCopyFab() {
    if (xCopyFabEl && xCopyFabEl.parentNode) {
      xCopyFabEl.parentNode.removeChild(xCopyFabEl);
    }
    xCopyFabEl = null;
  }

  function shouldShowXQuickCopyFab() {
    if (!isXSite()) return false;
    if (state !== 'idle' || pickModeActive) return false;
    const hasPostRoute = Boolean(getXStatusIdFromUrl());
    const hasArticleView = Boolean(document.querySelector('[data-testid="twitterArticleReadView"]'));
    if (!hasPostRoute && !hasArticleView) return false;
    return Boolean(extractXPostBodyText(null));
  }

  function updateXQuickCopyFab() {
    if (!shouldShowXQuickCopyFab()) {
      removeXQuickCopyFab();
      return;
    }
    const shadow = ensureUiHost();
    if (!xCopyFabEl || !xCopyFabEl.isConnected) {
      xCopyFabEl = document.createElement('button');
      xCopyFabEl.type = 'button';
      xCopyFabEl.className = 'x-copy-fab';
      xCopyFabEl.title = '一键复制当前 X 贴文正文（不含评论与统计）';
      xCopyFabEl.textContent = '📋 复制贴文正文';
      xCopyFabEl.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        copyXPostBody(null);
      });
      shadow.appendChild(xCopyFabEl);
    }
    xCopyFabEl.classList.toggle('dark', detectDarkSurface(document.body));
  }

  function initXQuickCopyFab() {
    if (!isXSite()) return;
    updateXQuickCopyFab();
    if (!xFabCheckTimer) {
      xFabCheckTimer = setInterval(updateXQuickCopyFab, 1200);
    }
  }

  function formatRateLabel(val) {
    if (Settings && typeof Settings.formatRate === 'function') {
      return Settings.formatRate(val);
    }
    const r = Math.max(0.5, Math.min(2.5, Number(val) || 1.0));
    return `${r.toFixed(2).replace(/0$/, '')}x`;
  }

  function setRateLive(nextRate, { debounceNative = false } = {}) {
    const clamped = Settings ? Settings.clampRate(nextRate) : Math.round(Math.max(0.5, Math.min(2.5, nextRate)) * 100) / 100;
    if (Math.abs(clamped - settings.rate) < 0.005) return;

    if (debounceNative && activeEngineInSentence === 'native' && state === 'playing') {
      settings = Settings ? Settings.normalizeSettings({ ...settings, rate: clamped }) : { ...settings, rate: clamped };
      updateCapsuleView();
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
    const nextRate = Settings && typeof Settings.stepRate === 'function'
      ? Settings.stepRate(settings.rate, direction)
      : Math.max(0.5, Math.min(2.5, +(settings.rate + (direction > 0 ? 0.25 : -0.25)).toFixed(2)));
    setRateLive(nextRate);
  }

  function closeRatePopover() {
    if (!ratePopoverOpen) return;
    ratePopoverOpen = false;
    updateCapsuleView();
  }

  function applyCapsulePosition() {
    if (!capsuleEl) return;
    if (capsuleCustomPos) {
      const rect = capsuleEl.getBoundingClientRect();
      const maxL = Math.max(8, window.innerWidth - Math.max(rect.width, 160) - 8);
      const maxT = Math.max(8, window.innerHeight - Math.max(rect.height, 44) - 8);
      const left = Math.max(8, Math.min(maxL, capsuleCustomPos.left));
      const top = Math.max(8, Math.min(maxT, capsuleCustomPos.top));
      capsuleEl.classList.add('custom-pos');
      capsuleEl.style.left = `${left}px`;
      capsuleEl.style.top = `${top}px`;
    } else {
      capsuleEl.classList.remove('custom-pos');
      capsuleEl.style.left = '50%';
      capsuleEl.style.top = '';
    }
  }

  function bindCapsuleDrag(handle) {
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let originLeft = 0;
    let originTop = 0;

    const onMove = (e) => {
      if (!dragging || !capsuleEl) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      capsuleCustomPos = { left: originLeft + dx, top: originTop + dy };
      applyCapsulePosition();
    };

    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('mouseup', onUp, true);
    };

    handle.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || !capsuleEl) return;
      e.preventDefault();
      e.stopPropagation();
      const rect = capsuleEl.getBoundingClientRect();
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      originLeft = rect.left;
      originTop = rect.top;
      window.addEventListener('mousemove', onMove, true);
      window.addEventListener('mouseup', onUp, true);
    });
  }

  function ensureCapsule() {
    const shadow = ensureUiHost();
    if (capsuleEl && capsuleEl.isConnected) return capsuleEl;

    capsuleEl = document.createElement('div');
    capsuleEl.className = 'capsule';
    capsuleEl.setAttribute('role', 'region');
    capsuleEl.setAttribute('aria-label', '网页朗读控制器');
    shadow.appendChild(capsuleEl);
    renderCapsuleStructure();
    applyCapsulePosition();
    return capsuleEl;
  }

  function renderCapsuleStructure() {
    if (!capsuleEl) return;
    capsuleEl.innerHTML = '';

    if (capsuleCollapsed) {
      capsuleEl.classList.add('collapsed');
      const dot = document.createElement('span');
      dot.className = 'orb-dot';
      const label = document.createElement('span');
      label.className = 'orb-label';
      label.dataset.role = 'orb-label';
      const expandBtn = document.createElement('button');
      expandBtn.type = 'button';
      expandBtn.className = 'icon-btn';
      expandBtn.title = '展开播放器';
      expandBtn.textContent = '↗';

      capsuleEl.appendChild(dot);
      capsuleEl.appendChild(label);
      capsuleEl.appendChild(expandBtn);
      capsuleEl.onclick = (e) => {
        e.stopPropagation();
        capsuleCollapsed = false;
        renderCapsuleStructure();
        updateCapsuleView();
        applyCapsulePosition();
      };
      return;
    }

    capsuleEl.classList.remove('collapsed');
    capsuleEl.onclick = null;

    const topRow = document.createElement('div');
    topRow.className = 'cap-top';

    const dragHandle = document.createElement('span');
    dragHandle.className = 'drag-handle';
    dragHandle.title = '拖动移动控制器';
    dragHandle.textContent = '⋮⋮';
    bindCapsuleDrag(dragHandle);

    const controls = document.createElement('div');
    controls.className = 'cap-controls';

    const prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'icon-btn';
    prevBtn.title = '上一句 (←)';
    prevBtn.textContent = '⏮';
    prevBtn.addEventListener('click', (e) => { e.stopPropagation(); prevSentence(); });

    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'icon-btn primary';
    playBtn.dataset.role = 'toggle';
    playBtn.title = '暂停 / 继续 (Space)';
    playBtn.textContent = '⏸';
    playBtn.addEventListener('click', (e) => { e.stopPropagation(); togglePauseResume(); });

    const nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'icon-btn';
    nextBtn.title = '下一句 (→)';
    nextBtn.textContent = '⏭';
    nextBtn.addEventListener('click', (e) => { e.stopPropagation(); nextSentence(); });

    controls.appendChild(prevBtn);
    controls.appendChild(playBtn);
    controls.appendChild(nextBtn);

    const textWrap = document.createElement('div');
    textWrap.className = 'cap-text-wrap';

    const sentenceLine = document.createElement('div');
    sentenceLine.className = 'cap-sentence';
    sentenceLine.dataset.role = 'sentence';

    const metaLine = document.createElement('div');
    metaLine.className = 'cap-meta';
    metaLine.dataset.role = 'meta';

    textWrap.appendChild(sentenceLine);
    textWrap.appendChild(metaLine);

    const rightActions = document.createElement('div');
    rightActions.className = 'cap-controls';

    const rateWrap = document.createElement('div');
    rateWrap.className = 'rate-wrap';
    rateWrap.dataset.role = 'rate-wrap';

    const rateStepper = document.createElement('div');
    rateStepper.className = 'rate-stepper';
    rateStepper.addEventListener('wheel', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const now = performance.now();
      if (now - rateWheelLastAt < 120) return;
      rateWheelLastAt = now;
      changeRateByStep(e.deltaY < 0 ? 1 : -1);
    }, { passive: false });

    const rateDecBtn = document.createElement('button');
    rateDecBtn.type = 'button';
    rateDecBtn.className = 'rate-step-btn';
    rateDecBtn.dataset.role = 'rate-dec';
    rateDecBtn.title = '减速 ([)';
    rateDecBtn.textContent = '−';
    rateDecBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      changeRateByStep(-1);
    });

    const rateValBtn = document.createElement('button');
    rateValBtn.type = 'button';
    rateValBtn.className = 'rate-val-btn';
    rateValBtn.dataset.role = 'rate';
    rateValBtn.title = '点击展开精调面板 · 双击重置 1.0x · 滚轮双向换档';
    rateValBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      ratePopoverOpen = !ratePopoverOpen;
      updateCapsuleView();
    });
    rateValBtn.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      ratePopoverOpen = false;
      setRateLive(1.0);
    });

    const rateIncBtn = document.createElement('button');
    rateIncBtn.type = 'button';
    rateIncBtn.className = 'rate-step-btn';
    rateIncBtn.dataset.role = 'rate-inc';
    rateIncBtn.title = '加速 (])';
    rateIncBtn.textContent = '+';
    rateIncBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      changeRateByStep(1);
    });

    rateStepper.appendChild(rateDecBtn);
    rateStepper.appendChild(rateValBtn);
    rateStepper.appendChild(rateIncBtn);

    // 上弹精调面板（细滑块）
    const ratePopover = document.createElement('div');
    ratePopover.className = 'rate-popover';
    ratePopover.dataset.role = 'rate-popover';
    ratePopover.hidden = true;
    ratePopover.addEventListener('click', (e) => e.stopPropagation());
    ratePopover.addEventListener('mousedown', (e) => e.stopPropagation());

    const popHead = document.createElement('div');
    popHead.className = 'rate-pop-head';
    const popTitle = document.createElement('span');
    popTitle.className = 'rate-pop-title';
    popTitle.dataset.role = 'rate-pop-title';
    popTitle.textContent = '语速 1.0x';
    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'rate-reset-btn';
    resetBtn.textContent = '重置 1.0x';
    resetBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setRateLive(1.0);
    });
    popHead.appendChild(popTitle);
    popHead.appendChild(resetBtn);

    const rateSlider = document.createElement('input');
    rateSlider.type = 'range';
    rateSlider.className = 'rate-slider';
    rateSlider.dataset.role = 'rate-slider';
    rateSlider.min = '0.5';
    rateSlider.max = '2.5';
    rateSlider.step = '0.05';
    rateSlider.addEventListener('input', (e) => {
      e.stopPropagation();
      setRateLive(parseFloat(e.target.value), { debounceNative: true });
    });

    ratePopover.appendChild(popHead);
    ratePopover.appendChild(rateSlider);

    rateWrap.appendChild(rateStepper);
    rateWrap.appendChild(ratePopover);

    const engineBtn = document.createElement('button');
    engineBtn.type = 'button';
    engineBtn.className = 'pill-btn';
    engineBtn.dataset.role = 'engine';
    engineBtn.title = '切换 系统语音 / AI 语音';
    engineBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const targetEngine = settings.engine === 'openai' ? 'native' : 'openai';
      persistSettingPatch({ engine: targetEngine });
      applyLiveSettingsChange({ ...settings, engine: targetEngine });
    });

    const spotlightBtn = document.createElement('button');
    spotlightBtn.type = 'button';
    spotlightBtn.className = 'icon-btn';
    spotlightBtn.dataset.role = 'spotlight';
    spotlightBtn.title = '开关专注聚光灯模式';
    spotlightBtn.textContent = '◐';
    spotlightBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const nextSpot = !settings.spotlightMode;
      persistSettingPatch({ spotlightMode: nextSpot });
      applyLiveSettingsChange({ ...settings, spotlightMode: nextSpot });
    });

    const panelBtn = document.createElement('button');
    panelBtn.type = 'button';
    panelBtn.className = 'icon-btn';
    panelBtn.title = '打开实时文稿与播客队列侧边栏';
    panelBtn.textContent = '☰';
    panelBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      safeSendRuntimeMessage({ type: 'BG_OPEN_SIDE_PANEL' });
    });

    const collapseBtn = document.createElement('button');
    collapseBtn.type = 'button';
    collapseBtn.className = 'icon-btn';
    collapseBtn.title = '折叠为迷你圆球';
    collapseBtn.textContent = '—';
    collapseBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      ratePopoverOpen = false;
      capsuleCollapsed = true;
      renderCapsuleStructure();
      updateCapsuleView();
      applyCapsulePosition();
    });

    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.className = 'icon-btn';
    stopBtn.title = '停止朗读 (Esc)';
    stopBtn.textContent = '✕';
    stopBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      stopReading();
    });

    if (isXSite()) {
      const copyXBtn = document.createElement('button');
      copyXBtn.type = 'button';
      copyXBtn.className = 'icon-btn';
      copyXBtn.dataset.role = 'copy-x';
      copyXBtn.title = '快速复制 X 贴文正文';
      copyXBtn.textContent = '📋';
      copyXBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        copyXPostBody(null);
      });
      rightActions.appendChild(copyXBtn);
    }
    rightActions.appendChild(rateWrap);
    rightActions.appendChild(engineBtn);
    rightActions.appendChild(spotlightBtn);
    rightActions.appendChild(panelBtn);
    rightActions.appendChild(collapseBtn);
    rightActions.appendChild(stopBtn);

    topRow.appendChild(dragHandle);
    topRow.appendChild(controls);
    topRow.appendChild(textWrap);
    topRow.appendChild(rightActions);

    const progressRow = document.createElement('div');
    progressRow.className = 'cap-progress-row';

    const track = document.createElement('div');
    track.className = 'progress-track';
    track.title = '点击进度条跳转朗读位置';
    const fill = document.createElement('div');
    fill.className = 'progress-fill';
    fill.dataset.role = 'progress-fill';
    track.appendChild(fill);

    track.addEventListener('click', (e) => {
      e.stopPropagation();
      if (sentences.length === 0) return;
      const rect = track.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
      const targetIdx = Math.min(sentences.length - 1, Math.floor(ratio * sentences.length));
      seekToSentence(targetIdx, 0);
    });

    // X 贴文正文读完后的确认继续条
    const confirmBar = document.createElement('div');
    confirmBar.className = 'cap-confirm-bar';
    confirmBar.dataset.role = 'confirm-bar';
    confirmBar.hidden = true;

    const confirmMsg = document.createElement('span');
    confirmMsg.className = 'cap-confirm-msg';
    confirmMsg.textContent = '📌 贴文正文已朗读完毕';

    const confirmActions = document.createElement('div');
    confirmActions.className = 'cap-confirm-actions';

    const continueBtn = document.createElement('button');
    continueBtn.type = 'button';
    continueBtn.className = 'confirm-primary-btn';
    continueBtn.dataset.role = 'confirm-continue';
    continueBtn.textContent = '继续朗读下方内容';
    continueBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      resumeReading();
    });

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'confirm-stop-btn';
    cancelBtn.dataset.role = 'confirm-stop';
    cancelBtn.textContent = '停止';
    cancelBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      stopReading();
    });

    confirmActions.appendChild(continueBtn);
    confirmActions.appendChild(cancelBtn);
    confirmBar.appendChild(confirmMsg);
    confirmBar.appendChild(confirmActions);

    progressRow.appendChild(track);
    capsuleEl.appendChild(confirmBar);
    capsuleEl.appendChild(topRow);
    capsuleEl.appendChild(progressRow);
  }

  function updateCapsuleView() {
    if (state === 'idle' || sentences.length === 0) {
      removeCapsule();
      return;
    }

    ensureCapsule();
    removeXQuickCopyFab();
    capsuleEl.classList.toggle('dark', currentDarkMode);
    capsuleEl.classList.toggle('paused', state === 'paused');

    const total = sentences.length;
    const idx = Math.max(0, Math.min(total - 1, sentenceIndex));
    const currentText = (sentences[idx] && sentences[idx].text) || '';
    const remSec = TextEngine
      ? TextEngine.estimateRemainingSeconds(sentences, idx, settings.rate, estimatedMsPerUnit)
      : 0;
    const remText = TextEngine ? TextEngine.formatDuration(remSec) : '';

    if (capsuleCollapsed) {
      const orbLabel = capsuleEl.querySelector('[data-role="orb-label"]');
      if (orbLabel) {
        orbLabel.textContent = `${state === 'paused' ? '已暂停' : '朗读中'} ${idx + 1}/${total}`;
      }
      return;
    }

    const toggleBtn = capsuleEl.querySelector('[data-role="toggle"]');
    const sentenceLine = capsuleEl.querySelector('[data-role="sentence"]');
    const metaLine = capsuleEl.querySelector('[data-role="meta"]');
    const rateBtn = capsuleEl.querySelector('[data-role="rate"]');
    const rateDecBtn = capsuleEl.querySelector('[data-role="rate-dec"]');
    const rateIncBtn = capsuleEl.querySelector('[data-role="rate-inc"]');
    const ratePopover = capsuleEl.querySelector('[data-role="rate-popover"]');
    const ratePopTitle = capsuleEl.querySelector('[data-role="rate-pop-title"]');
    const rateSlider = capsuleEl.querySelector('[data-role="rate-slider"]');
    const engineBtn = capsuleEl.querySelector('[data-role="engine"]');
    const spotlightBtn = capsuleEl.querySelector('[data-role="spotlight"]');
    const progressFill = capsuleEl.querySelector('[data-role="progress-fill"]');

    if (toggleBtn) {
      toggleBtn.textContent = state === 'paused' ? '▶' : '⏸';
      toggleBtn.classList.toggle('paused-primary', state === 'paused');
    }
    if (sentenceLine) {
      sentenceLine.textContent = currentText;
    }
    const confirmBar = capsuleEl.querySelector('[data-role="confirm-bar"]');
    if (confirmBar) {
      confirmBar.hidden = !awaitingContinueConfirm;
    }
    if (metaLine) {
      const statusTxt = awaitingContinueConfirm
        ? '正文已读完·等待确认'
        : (state === 'paused' ? '已暂停' : '朗读中');
      const langTag = sentences[idx] && sentences[idx].lang === 'en' ? 'EN' : '中';
      metaLine.textContent = `${statusTxt} · ${idx + 1}/${total} · 剩 ${remText} · ${langTag}`;
      metaLine.title = '提示：朗读中可按 Alt+单击 或双击网页任意文字位置直接跳转';
    }
    const minRate = (Settings && Settings.MIN_RATE) || 0.5;
    const maxRate = (Settings && Settings.MAX_RATE) || 2.5;
    const rateLabel = formatRateLabel(settings.rate);
    if (rateBtn) {
      rateBtn.textContent = rateLabel;
      rateBtn.classList.toggle('open', ratePopoverOpen);
    }
    if (rateDecBtn) {
      rateDecBtn.disabled = settings.rate <= minRate + 0.01;
    }
    if (rateIncBtn) {
      rateIncBtn.disabled = settings.rate >= maxRate - 0.01;
    }
    if (ratePopover) {
      ratePopover.hidden = !ratePopoverOpen;
    }
    if (ratePopTitle) {
      ratePopTitle.textContent = `语速 ${rateLabel}`;
    }
    if (rateSlider) {
      rateSlider.value = String(settings.rate);
    }
    if (engineBtn) {
      const isAi = activeEngineInSentence === 'openai' || settings.engine === 'openai';
      engineBtn.textContent = isAi ? 'AI 语音' : '系统语音';
      engineBtn.classList.toggle('ai-active', isAi);
    }
    if (spotlightBtn) {
      spotlightBtn.classList.toggle('active', Boolean(settings.spotlightMode));
    }
    if (progressFill) {
      const pct = total > 0 ? Math.min(100, Math.round(((idx + 1) / total) * 100)) : 0;
      progressFill.style.width = `${pct}%`;
    }
  }

  function showTransientNotice(message, durationMs = 2600) {
    const shadow = ensureUiHost();
    if (noticeTimer) {
      clearTimeout(noticeTimer);
      noticeTimer = null;
    }
    if (!noticeEl || !noticeEl.isConnected) {
      noticeEl = document.createElement('div');
      noticeEl.className = 'toast toast-center';
      shadow.appendChild(noticeEl);
    }
    noticeEl.textContent = message;
    noticeTimer = setTimeout(() => {
      if (noticeEl && noticeEl.parentNode) {
        noticeEl.parentNode.removeChild(noticeEl);
      }
      noticeEl = null;
      noticeTimer = null;
    }, durationMs);
  }

  // ---------- 划词迷你气泡 ----------

  function hideSelectionBubble() {
    if (selectionBubbleTimer) {
      clearTimeout(selectionBubbleTimer);
      selectionBubbleTimer = null;
    }
    if (bubbleEl && bubbleEl.parentNode) {
      bubbleEl.parentNode.removeChild(bubbleEl);
    }
    bubbleEl = null;
  }

  function maybeShowSelectionBubble() {
    if (!settings.selectionBubble || pickModeActive) {
      hideSelectionBubble();
      return;
    }
    const activeEl = document.activeElement;
    if (activeEl && isEditableTarget(activeEl)) {
      hideSelectionBubble();
      return;
    }

    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      hideSelectionBubble();
      return;
    }

    const text = sel.toString().trim();
    if (text.length < 2) {
      hideSelectionBubble();
      return;
    }

    const range = sel.getRangeAt(0);
    const rects = range.getClientRects();
    const anchorRect = rects && rects.length > 0 ? rects[0] : range.getBoundingClientRect();
    if (!anchorRect || (anchorRect.width < 2 && anchorRect.height < 2)) {
      hideSelectionBubble();
      return;
    }

    const shadow = ensureUiHost();
    if (!bubbleEl || !bubbleEl.isConnected) {
      bubbleEl = document.createElement('button');
      bubbleEl.type = 'button';
      bubbleEl.className = 'sel-bubble';
      bubbleEl.textContent = '🔊 朗读';
      bubbleEl.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      bubbleEl.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const doc = extractSelectionDoc();
        hideSelectionBubble();
        if (doc && doc.text) {
          startReading(doc, { source: 'selection' });
        }
      });
      shadow.appendChild(bubbleEl);
    }

    const topCandidate = anchorRect.top - 38;
    const top = topCandidate >= 8 ? topCandidate : Math.min(window.innerHeight - 40, anchorRect.bottom + 8);
    const left = Math.max(8, Math.min(window.innerWidth - 96, anchorRect.left + anchorRect.width / 2 - 40));
    bubbleEl.style.top = `${Math.round(top)}px`;
    bubbleEl.style.left = `${Math.round(left)}px`;
  }

  document.addEventListener('mouseup', (e) => {
    if (e.button !== 0 || pickModeActive) return;
    if (e.target && isOwnUiElement(e.target)) return;
    if (selectionBubbleTimer) clearTimeout(selectionBubbleTimer);
    selectionBubbleTimer = setTimeout(() => {
      selectionBubbleTimer = null;
      maybeShowSelectionBubble();
    }, 50);
  });

  document.addEventListener('mousedown', (e) => {
    if (e.target && isOwnUiElement(e.target)) {
      if (ratePopoverOpen && capsuleEl) {
        const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
        const rateWrap = capsuleEl.querySelector('[data-role="rate-wrap"]');
        if (rateWrap && !path.includes(rateWrap)) {
          closeRatePopover();
        }
      }
      return;
    }
    closeRatePopover();
    hideSelectionBubble();
  }, true);

  // ---------- 断点续听存储与恢复轻提示 ----------

  function dismissResumeToast() {
    if (resumeToastTimer) {
      clearTimeout(resumeToastTimer);
      resumeToastTimer = null;
    }
    if (resumeToastEl && resumeToastEl.parentNode) {
      resumeToastEl.parentNode.removeChild(resumeToastEl);
    }
    resumeToastEl = null;
  }

  async function saveReadingBookmark(index) {
    if (currentReadingSource !== 'article') return;
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local || !Settings || !TextEngine) return;
    if (sentences.length < 4) return;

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
        // 控制最多保留 100 篇
        const entries = Object.entries(bookmarks);
        if (entries.length > 100) {
          entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
          const trimmed = Object.fromEntries(entries.slice(0, 100));
          await chrome.storage.local.set({ [key]: trimmed });
          return;
        }
      }
      await chrome.storage.local.set({ [key]: bookmarks });
    } catch (_) {}
  }

  async function checkResumeBookmarkPrompt() {
    if (state !== 'idle' || !settings.autoResumePrompt) return;
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local || !Settings || !TextEngine) return;

    const urlKey = TextEngine.normalizePageUrl(window.location.href);
    if (!urlKey) return;

    try {
      const key = Settings.STORAGE_KEYS.BOOKMARKS;
      const stored = await chrome.storage.local.get([key]);
      const bookmarks = stored[key] && typeof stored[key] === 'object' ? stored[key] : {};
      const bm = bookmarks[urlKey];
      if (!bm || !bm.totalSentences || bm.sentenceIndex < 1) return;

      const pct = Math.round((bm.sentenceIndex / bm.totalSentences) * 100);
      if (pct < 3 || pct > 96) return;

      const shadow = ensureUiHost();
      dismissResumeToast();

      resumeToastEl = document.createElement('div');
      resumeToastEl.className = 'toast';

      const msg = document.createElement('span');
      msg.textContent = `🔖 上次听到 ${pct}%`;

      const resumeBtn = document.createElement('button');
      resumeBtn.type = 'button';
      resumeBtn.className = 'toast-action';
      resumeBtn.textContent = '继续朗读';
      resumeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        dismissResumeToast();
        const articleDoc = extractArticleDoc();
        startReading(articleDoc, {
          source: 'article',
          resumeBookmark: bm
        });
      });

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'toast-close';
      closeBtn.textContent = '×';
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        dismissResumeToast();
      });

      resumeToastEl.appendChild(msg);
      resumeToastEl.appendChild(resumeBtn);
      resumeToastEl.appendChild(closeBtn);
      shadow.appendChild(resumeToastEl);

      resumeToastTimer = setTimeout(dismissResumeToast, 10000);
    } catch (_) {}
  }

  // ========== 光标点选模式 ==========

  function clearPickHover() {
    if (hoveredPickEl) {
      hoveredPickEl.classList.remove('__tts-pick-hover');
      hoveredPickEl = null;
    }
  }

  function findHighlightableBlock(target) {
    let cur = target && target.nodeType === Node.ELEMENT_NODE ? target : target && target.parentElement;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (isOwnUiElement(cur)) return null;
      if (BLOCK_TAGS.has(cur.tagName) && (cur.innerText || '').trim().length > 0) {
        return cur;
      }
      cur = cur.parentElement;
    }
    return target && target.nodeType === Node.ELEMENT_NODE && !isOwnUiElement(target) ? target : null;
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
    if (!pickModeActive) return;
    if (e.target && isOwnUiElement(e.target)) return;

    e.preventDefault();
    e.stopPropagation();

    const point = getCaretPoint(e.clientX, e.clientY);
    exitPickMode();

    const xPlan = isXSite() ? extractXPostReadingPlan(point) : null;
    if (xPlan) {
      startReading(xPlan, { source: 'point', isXPlan: true });
      return;
    }

    const doc = extractDocFromPoint(point);
    if (doc && doc.text) {
      startReading(doc, { source: 'point' });
    } else {
      showTransientNotice('未在点击位置找到可朗读的文字');
    }
  }

  function handlePickKeyDown(e) {
    if (e.key === 'Escape') {
      exitPickMode();
    }
  }

  function enterPickMode(opts = {}) {
    exitPickMode();
    hideSelectionBubble();
    if (opts.settings) {
      settings = Settings ? Settings.normalizeSettings({ ...settings, ...opts.settings }) : { ...settings, ...opts.settings };
    } else if (opts.rate || opts.voiceName) {
      settings = {
        ...settings,
        rate: opts.rate || settings.rate,
        selectedVoice: opts.voiceName || settings.selectedVoice
      };
    }

    pickModeActive = true;
    document.body.classList.add('__tts-pick-mode');

    const shadow = ensureUiHost();
    pickBannerEl = document.createElement('div');
    pickBannerEl.className = 'pick-banner';

    const msg = document.createElement('span');
    msg.textContent = '🎯 点击网页任意文字位置，从光标处往下朗读';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'banner-btn';
    cancelBtn.textContent = '取消 (Esc)';
    cancelBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      exitPickMode();
    });

    pickBannerEl.appendChild(msg);
    pickBannerEl.appendChild(cancelBtn);
    shadow.appendChild(pickBannerEl);

    document.addEventListener('mousemove', handlePickMouseMove, true);
    document.addEventListener('click', handlePickClick, true);
    document.addEventListener('keydown', handlePickKeyDown, true);
  }

  function exitPickMode() {
    if (!pickModeActive) return;
    pickModeActive = false;
    clearPickHover();
    document.body.classList.remove('__tts-pick-mode');

    if (pickBannerEl && pickBannerEl.parentNode) {
      pickBannerEl.parentNode.removeChild(pickBannerEl);
    }
    pickBannerEl = null;

    document.removeEventListener('mousemove', handlePickMouseMove, true);
    document.removeEventListener('click', handlePickClick, true);
    document.removeEventListener('keydown', handlePickKeyDown, true);
  }

  document.addEventListener('contextmenu', (e) => {
    lastContextPoint = getCaretPoint(e.clientX, e.clientY);
  }, true);

  // ========== 朗读中交互：Alt+单击 / 双击跳转 + 快捷键 ==========

  function handleClickToSeek(e) {
    if (state === 'idle' || pickModeActive) return;
    if (e.target && isOwnUiElement(e.target)) return;
    if (isEditableTarget(e.target)) return;

    const isAltClick = e.type === 'click' && e.altKey;
    const isDoubleClick = e.type === 'dblclick' && !(e.target && e.target.closest && e.target.closest('a, button'));
    if (!isAltClick && !isDoubleClick) return;

    const point = getCaretPoint(e.clientX, e.clientY);
    if (!point) return;

    const hit = findSentenceAndOffsetByPoint(point);
    if (hit) {
      e.preventDefault();
      e.stopPropagation();
      if (isDoubleClick) {
        const sel = window.getSelection();
        if (sel) sel.removeAllRanges();
        hideSelectionBubble();
      }
      seekToSentence(hit.sentenceIndex, hit.spokenOffset);
    } else if (isAltClick) {
      // 若 Alt+点击在当前提取区域之外，直接从新位置起读
      const doc = extractDocFromPoint(point);
      if (doc && doc.text) {
        e.preventDefault();
        e.stopPropagation();
        startReading(doc, { source: 'point' });
      }
    }
  }

  function handleReadingKeyDown(e) {
    if (state === 'idle' || pickModeActive) return;
    if (isEditableTarget(document.activeElement) || isEditableTarget(e.target)) return;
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
      if (ratePopoverOpen) {
        closeRatePopover();
      } else {
        stopReading();
      }
    }
  }

  // ========== 朗读同步高亮、聚光灯与自动滚动 ==========

  function ensureOverlay() {
    if (overlayEl && overlayEl.isConnected) return overlayEl;

    overlayEl = document.getElementById('__tts_reader_overlay');
    if (!overlayEl) {
      overlayEl = document.createElement('div');
      overlayEl.id = '__tts_reader_overlay';
      overlayEl.setAttribute('aria-hidden', 'true');

      scrimTopEl = document.createElement('div');
      scrimTopEl.className = '__tts-spotlight-scrim';
      scrimBottomEl = document.createElement('div');
      scrimBottomEl.className = '__tts-spotlight-scrim';

      sentenceLayerEl = document.createElement('div');
      wordLayerEl = document.createElement('div');

      overlayEl.appendChild(scrimTopEl);
      overlayEl.appendChild(scrimBottomEl);
      overlayEl.appendChild(sentenceLayerEl);
      overlayEl.appendChild(wordLayerEl);
      (document.body || document.documentElement).appendChild(overlayEl);
    } else {
      scrimTopEl = overlayEl.children[0];
      scrimBottomEl = overlayEl.children[1];
      sentenceLayerEl = overlayEl.children[2];
      wordLayerEl = overlayEl.children[3];
    }
    return overlayEl;
  }

  function destroyOverlay() {
    if (layoutRafId !== null) {
      cancelAnimationFrame(layoutRafId);
      layoutRafId = null;
    }
    if (overlayEl && overlayEl.parentNode) {
      overlayEl.parentNode.removeChild(overlayEl);
    }
    overlayEl = null;
    scrimTopEl = null;
    scrimBottomEl = null;
    sentenceLayerEl = null;
    wordLayerEl = null;
    detachTrackerListeners();
  }

  function handleLayoutChange() {
    hideSelectionBubble();
    if (state === 'idle' || activeSentenceIndex < 0) return;
    if (layoutRafId !== null) return;
    layoutRafId = requestAnimationFrame(() => {
      layoutRafId = null;
      renderReadingOverlay({ smoothCursor: false, allowAutoScroll: false });
      applyCapsulePosition();
    });
  }

  function handleUserScrollIntent() {
    lastUserScrollTime = performance.now();
  }

  function handleSpaNavigation() {
    if (state === 'idle') return;
    const currentUrl = TextEngine ? TextEngine.normalizePageUrl(window.location.href) : window.location.href.split('#')[0];
    if (readingStartUrl && currentUrl !== readingStartUrl) {
      stopReading();
      showTransientNotice('检测到页面切换，已停止朗读');
    }
  }

  function attachTrackerListeners() {
    if (trackerListenersAttached) return;
    trackerListenersAttached = true;
    window.addEventListener('scroll', handleLayoutChange, { capture: true, passive: true });
    window.addEventListener('resize', handleLayoutChange, { passive: true });
    window.addEventListener('wheel', handleUserScrollIntent, { capture: true, passive: true });
    window.addEventListener('touchmove', handleUserScrollIntent, { capture: true, passive: true });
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
    window.removeEventListener('scroll', handleLayoutChange, { capture: true });
    window.removeEventListener('resize', handleLayoutChange);
    window.removeEventListener('wheel', handleUserScrollIntent, { capture: true });
    window.removeEventListener('touchmove', handleUserScrollIntent, { capture: true });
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

  function getMergedDomSpans(runs, sliceStart, sliceEnd) {
    const spans = [];
    for (const run of runs) {
      if (run.textEnd <= sliceStart) continue;
      if (run.textStart >= sliceEnd) break;
      if (!run.node || !run.node.isConnected) continue;

      const valueLen = run.node.nodeValue ? run.node.nodeValue.length : 0;
      if (valueLen === 0) continue;

      const ovStart = Math.max(run.textStart, sliceStart);
      const ovEnd = Math.min(run.textEnd, sliceEnd);
      if (ovStart >= ovEnd) continue;

      let nodeStart = run.nodeStart;
      let nodeEnd = run.nodeEnd;
      if (!run.collapsed) {
        nodeStart = run.nodeStart + (ovStart - run.textStart);
        nodeEnd = run.nodeStart + (ovEnd - run.textStart);
      }

      nodeStart = Math.max(0, Math.min(valueLen, nodeStart));
      nodeEnd = Math.max(0, Math.min(valueLen, nodeEnd));
      if (nodeStart >= nodeEnd) continue;

      const prev = spans[spans.length - 1];
      if (prev && prev.node === run.node && prev.nodeEnd === nodeStart) {
        prev.nodeEnd = nodeEnd;
      } else {
        spans.push({ node: run.node, nodeStart, nodeEnd });
      }
    }
    return spans;
  }

  function getClientRectsForSlice(runs, sliceStart, sliceEnd) {
    if (!runs || runs.length === 0 || sliceStart >= sliceEnd) return [];
    const spans = getMergedDomSpans(runs, sliceStart, sliceEnd);
    const rects = [];
    const range = document.createRange();

    for (const span of spans) {
      try {
        range.setStart(span.node, span.nodeStart);
        range.setEnd(span.node, span.nodeEnd);
        const list = range.getClientRects();
        for (let i = 0; i < list.length; i++) {
          const r = list[i];
          if (r.width >= 0.5 && r.height >= 2) {
            rects.push(r);
          }
        }
      } catch (_) {}
    }
    return rects;
  }

  function findNearestRunIndex(sentence, charIndex) {
    const text = sentence.text;
    const len = text.length;
    if (len === 0 || !sentence.runs || sentence.runs.length === 0) return -1;

    let idx = Math.max(0, Math.min(len - 1, charIndex));
    while (idx < len && /\s/.test(text[idx])) idx++;
    if (idx >= len) {
      idx = Math.max(0, Math.min(len - 1, charIndex));
      while (idx > 0 && /\s/.test(text[idx])) idx--;
    }

    for (const run of sentence.runs) {
      if (!run.node || !run.node.isConnected) continue;
      if (idx >= run.textStart && idx < run.textEnd) return idx;
      if (run.textStart > idx) return run.textStart;
    }

    for (let i = sentence.runs.length - 1; i >= 0; i--) {
      const run = sentence.runs[i];
      if (run.node && run.node.isConnected && run.textEnd > run.textStart) {
        return run.textEnd - 1;
      }
    }
    return -1;
  }

  function getCursorInfoAtChar(sentence, charIndex, fallbackRects) {
    const resolvedIdx = findNearestRunIndex(sentence, charIndex);
    if (resolvedIdx >= 0) {
      const code = sentence.text.charCodeAt(resolvedIdx);
      const step = (code >= 0xD800 && code <= 0xDBFF && resolvedIdx + 1 < sentence.text.length) ? 2 : 1;
      const spans = getMergedDomSpans(sentence.runs, resolvedIdx, resolvedIdx + step);
      if (spans.length > 0) {
        const span = spans[0];
        const range = document.createRange();
        try {
          range.setStart(span.node, span.nodeStart);
          range.setEnd(span.node, span.nodeEnd);
          const list = range.getClientRects();
          for (let i = 0; i < list.length; i++) {
            const r = list[i];
            if (r.height >= 4) {
              const parentEl = span.node.parentElement;
              const isRtl = parentEl && window.getComputedStyle(parentEl).direction === 'rtl';
              return {
                x: isRtl ? r.right : r.left,
                y: r.top,
                height: Math.max(14, r.height),
                rect: r,
                anchorEl: parentEl
              };
            }
          }
        } catch (_) {}
      }
    }

    if (fallbackRects && fallbackRects.length > 0) {
      const r = fallbackRects[0];
      return {
        x: r.left,
        y: r.top,
        height: Math.max(14, r.height),
        rect: r,
        anchorEl: null
      };
    }
    return null;
  }

  function renderRectsIntoLayer(layerEl, rects, className) {
    if (!layerEl) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const visible = [];

    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      if (r.bottom < -40 || r.top > vh + 40 || r.right < -40 || r.left > vw + 40) continue;
      visible.push(r);
    }

    while (layerEl.childNodes.length > visible.length) {
      layerEl.removeChild(layerEl.lastChild);
    }
    while (layerEl.childNodes.length < visible.length) {
      const box = document.createElement('div');
      box.className = className;
      layerEl.appendChild(box);
    }

    for (let i = 0; i < visible.length; i++) {
      const r = visible[i];
      const box = layerEl.childNodes[i];
      box.style.left = `${r.left}px`;
      box.style.top = `${r.top}px`;
      box.style.width = `${r.width}px`;
      box.style.height = `${r.height}px`;
    }
  }

  function updateSpotlightScrims(sentenceRects) {
    if (!overlayEl || !scrimTopEl || !scrimBottomEl) return;
    const active = Boolean(settings.spotlightMode) && sentenceRects.length > 0;
    overlayEl.classList.toggle('__tts-spotlight-active', active);
    if (!active) {
      scrimTopEl.style.height = '0px';
      scrimBottomEl.style.height = '0px';
      return;
    }

    let minTop = Infinity;
    let maxBottom = -Infinity;
    for (const r of sentenceRects) {
      if (r.top < minTop) minTop = r.top;
      if (r.bottom > maxBottom) maxBottom = r.bottom;
    }

    const pad = 14;
    const bandTop = Math.max(0, Math.min(window.innerHeight, minTop - pad));
    const bandBottom = Math.max(bandTop, Math.min(window.innerHeight, maxBottom + pad));

    scrimTopEl.style.top = '0px';
    scrimTopEl.style.height = `${Math.round(bandTop)}px`;
    scrimBottomEl.style.top = `${Math.round(bandBottom)}px`;
    scrimBottomEl.style.height = `${Math.max(0, Math.round(window.innerHeight - bandBottom))}px`;
  }

  function findScrollContainer(el) {
    let cur = el;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const style = window.getComputedStyle(cur);
      if (
        style &&
        (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
        cur.scrollHeight > cur.clientHeight + 4
      ) {
        return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function autoScrollIfNeeded(cursorInfo, force = false) {
    if (!cursorInfo || !cursorInfo.rect) return;
    const now = performance.now();
    if (now - lastUserScrollTime < 3000) return;
    if (!force && now - lastAutoScrollTime < 350) return;

    const r = cursorInfo.rect;
    const scrollContainer = cursorInfo.anchorEl ? findScrollContainer(cursorInfo.anchorEl) : null;

    if (scrollContainer) {
      const cRect = scrollContainer.getBoundingClientRect();
      const safeTop = Math.max(cRect.top + 28, 48);
      const safeBottom = Math.min(cRect.bottom - 28, window.innerHeight - 120);
      if (r.top < safeTop || r.bottom > safeBottom) {
        const targetTop = Math.max(safeTop + 16, cRect.top + cRect.height * 0.35);
        scrollContainer.scrollBy({ top: r.top - targetTop, behavior: 'smooth' });
        lastAutoScrollTime = now;
      }
      return;
    }

    const safeTop = 48;
    const safeBottom = window.innerHeight - 120;
    if (r.top < safeTop || r.bottom > safeBottom) {
      const targetTop = Math.max(88, window.innerHeight * 0.35);
      window.scrollBy({ top: r.top - targetTop, behavior: 'smooth' });
      lastAutoScrollTime = now;
    }
  }

  function renderReadingOverlay({ allowAutoScroll = false, forceAutoScroll = false } = {}) {
    if (state === 'idle' || activeSentenceIndex < 0 || !sentences[activeSentenceIndex]) {
      destroyOverlay();
      return;
    }

    const sentence = sentences[activeSentenceIndex];
    if (!sentence.runs || sentence.runs.length === 0) {
      if (overlayEl) {
        renderRectsIntoLayer(sentenceLayerEl, [], '__tts-sentence-rect');
        renderRectsIntoLayer(wordLayerEl, [], '__tts-word-rect');
        updateSpotlightScrims([]);
      }
      return;
    }

    ensureOverlay();
    attachTrackerListeners();

    const sentenceRects = getClientRectsForSlice(sentence.runs, 0, sentence.text.length);
    const wordEnd = Math.min(sentence.text.length, activeWordStart + Math.max(1, activeWordLength));
    const wordRects = getClientRectsForSlice(sentence.runs, activeWordStart, wordEnd);

    const anchorInfo = getCursorInfoAtChar(
      sentence,
      activeCursorIndex,
      wordRects.length > 0 ? wordRects : sentenceRects
    );

    currentDarkMode = detectDarkSurface(anchorInfo && anchorInfo.anchorEl ? anchorInfo.anchorEl : document.body);
    const isPaused = state === 'paused';

    overlayEl.classList.toggle('__tts-overlay-dark', currentDarkMode);
    overlayEl.classList.toggle('__tts-overlay-paused', isPaused);
    if (capsuleEl) {
      capsuleEl.classList.toggle('dark', currentDarkMode);
    }

    renderRectsIntoLayer(sentenceLayerEl, sentenceRects, '__tts-sentence-rect');
    renderRectsIntoLayer(wordLayerEl, wordRects, '__tts-word-rect');
    updateSpotlightScrims(sentenceRects);

    if (anchorInfo && allowAutoScroll && state === 'playing') {
      autoScrollIfNeeded(anchorInfo, forceAutoScroll);
    }
  }

  // ---------- 词区间解析（从 spoken 位置映射回 display 原文区间） ----------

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

  function updateCursorFromSpokenPos(sentence, spokenIdx, spokenLen = 0, opts = {}) {
    activeSpokenIndex = Math.max(0, Math.min(Math.max(0, sentence.spokenText.length - 1), spokenIdx));
    const mapped = TextEngine
      ? TextEngine.mapSpokenRangeToDisplay(sentence, activeSpokenIndex, spokenLen)
      : { start: activeSpokenIndex, length: Math.max(1, spokenLen || 1) };

    const wordSpan = spokenLen > 0
      ? resolveDisplayWordSpan(sentence, mapped.start, mapped.length)
      : resolveDisplayWordSpan(sentence, mapped.start, 0);

    activeCursorIndex = wordSpan.start;
    activeWordStart = wordSpan.start;
    activeWordLength = wordSpan.length;

    renderReadingOverlay({
      allowAutoScroll: opts.allowAutoScroll !== false,
      forceAutoScroll: Boolean(opts.forceAutoScroll)
    });
  }

  // ---------- 混合同步追踪（onboundary + 自适应校准回退 + 看门狗） ----------

  function getActiveElapsedMs(timing) {
    if (!timing) return 0;
    const now = timing.pausedAt > 0 ? timing.pausedAt : performance.now();
    return Math.max(0, now - timing.startedAt - timing.pausedTotalMs);
  }

  function stopFallbackTracker() {
    if (fallbackRafId !== null) {
      cancelAnimationFrame(fallbackRafId);
      fallbackRafId = null;
    }
    if (startSafeguardTimer !== null) {
      clearTimeout(startSafeguardTimer);
      startSafeguardTimer = null;
    }
    if (nativeWatchdogTimer !== null) {
      clearTimeout(nativeWatchdogTimer);
      nativeWatchdogTimer = null;
    }
  }

  function startFallbackTracker(timing) {
    if (fallbackRafId !== null) {
      cancelAnimationFrame(fallbackRafId);
      fallbackRafId = null;
    }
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
        const targetWeight = baseWeight + deltaMs / msPerUnit;
        let nextSpokenIdx = TextEngine.findCharIndexForWeight(
          timing.sentence.charWeights,
          timing.fallbackBaseSpokenIndex,
          targetWeight
        );

        while (
          nextSpokenIdx + 1 < timing.sentence.spokenText.length &&
          /\s/.test(timing.sentence.spokenText[nextSpokenIdx])
        ) {
          nextSpokenIdx++;
        }

        if (nextSpokenIdx !== activeSpokenIndex) {
          updateCursorFromSpokenPos(timing.sentence, nextSpokenIdx, 0, {
            smoothCursor: true,
            allowAutoScroll: true
          });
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

    const observedBaseMsPerUnit = (activeElapsed * Math.max(0.5, settings.rate)) / totalWeight;
    const clamped = Math.max(110, Math.min(420, observedBaseMsPerUnit));
    estimatedMsPerUnit = estimatedMsPerUnit * 0.65 + clamped * 0.35;
  }

  // ========== 朗读播放调度（Native + AI TTS 预加载） ==========

  function notifyBackgroundUpdate(extra = {}) {
    const remSec = TextEngine
      ? TextEngine.estimateRemainingSeconds(sentences, sentenceIndex, settings.rate, estimatedMsPerUnit)
      : 0;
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
    if (activeEngineInSentence === 'openai') {
      safeSendRuntimeMessage({ type: 'BG_OFFSCREEN_STOP' });
    }
    try {
      speechSynthesis.cancel();
    } catch (_) {}

    state = 'paused';
    awaitingContinueConfirm = true;
    pauseAfterIndex = -1; // 仅在正文末尾暂停一次，确认后正常继续读下方内容
    sentenceIndex = nextIndex;
    activeSentenceIndex = nextIndex;
    pausedSpokenOffset = 0;
    activeSpokenIndex = 0;

    if (sentences[nextIndex]) {
      updateCursorFromSpokenPos(sentences[nextIndex], 0, 0, {
        allowAutoScroll: false,
        forceAutoScroll: false
      });
    }
    if (capsuleCollapsed) {
      capsuleCollapsed = false;
      renderCapsuleStructure();
      applyCapsulePosition();
    }
    updateCapsuleView();
    notifyBackgroundUpdate();
  }

  function advanceAfterSentence(finishedIndex) {
    if (
      pauseAfterIndex >= 0 &&
      finishedIndex === pauseAfterIndex &&
      finishedIndex + 1 < sentences.length
    ) {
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

      const absSpokenIdx = Math.max(
        0,
        Math.min(sentence.spokenText.length - 1, baseOffset + event.charIndex)
      );
      if (!timing.speechStarted) {
        timing.startedAt = performance.now();
        timing.speechStarted = true;
        startFallbackTracker(timing);
      }

      const activeElapsed = getActiveElapsedMs(timing);
      timing.boundaryCount++;
      if (event.charIndex > 0 || timing.boundaryCount >= 2) {
        timing.hasAdvancedBoundary = true;
      }
      timing.lastBoundaryActiveMs = activeElapsed;
      timing.fallbackBaseSpokenIndex = absSpokenIdx;
      timing.fallbackBaseActiveMs = activeElapsed;

      const explicitLen = typeof event.charLength === 'number' && event.charLength > 0
        ? event.charLength
        : 0;
      updateCursorFromSpokenPos(sentence, absSpokenIdx, explicitLen, {
        smoothCursor: true,
        allowAutoScroll: true
      });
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
    updateCapsuleView();
    notifyBackgroundUpdate();
    speechSynthesis.speak(utterance);

    // 兜底启动追踪（防止某些语音延迟触发 onstart）
    startSafeguardTimer = setTimeout(() => {
      startSafeguardTimer = null;
      if (state === 'playing' && currentUtterance === utterance && !timing.speechStarted) {
        timing.startedAt = performance.now();
        timing.speechStarted = true;
        startFallbackTracker(timing);
      }
    }, 450);

    // 看门狗防 Chrome 长句静音卡死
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
    activeEngineInSentence = 'openai';
    currentUtterance = null;
    utteranceTiming = null;
    updateCapsuleView();
    notifyBackgroundUpdate();

    const prefetchTexts = [];
    for (let k = 1; k <= 2; k++) {
      if (index + k < sentences.length) {
        prefetchTexts.push(sentences[index + k].spokenText);
      }
    }

    const res = await safeSendRuntimeMessage({
      type: 'BG_PLAY_AI_SENTENCE',
      sessionId: sid,
      index,
      spokenText: sentence.spokenText,
      prefetchTexts,
      rate: settings.rate
    });

    if (state !== 'playing' || activeSessionId !== sid || sentenceIndex !== index) {
      return;
    }

    if (!res || !res.ok) {
      if (res && res.stale) return;
      const errMsg = (res && res.error) || 'AI 语音合成失败';
      if (settings.aiFallbackToNative) {
        showTransientNotice(`AI 语音不可用，已自动切换系统语音（${errMsg.slice(0, 48)}）`, 3600);
        speakSentenceNative(index, 0);
      } else {
        state = 'paused';
        showTransientNotice(`AI 语音失败：${errMsg.slice(0, 60)}`, 4000);
        updateCapsuleView();
        renderReadingOverlay({ smoothCursor: false, allowAutoScroll: false });
        notifyBackgroundUpdate({ errorMessage: errMsg });
      }
    }
  }

  function speakSentence(index, spokenOffset = 0) {
    stopFallbackTracker();
    try {
      speechSynthesis.cancel();
    } catch (_) {}

    if (index >= sentences.length) {
      saveReadingBookmark(-1);
      state = 'idle';
      utteranceTiming = null;
      currentUtterance = null;
      activeSentenceIndex = -1;
      sentences = [];
      sentenceIndex = 0;
      destroyOverlay();
      removeCapsule();
      safeSendRuntimeMessage({ type: 'TAB_SESSION_STOP' });
      showTransientNotice('✅ 朗读完成', 2200);
      return;
    }

    sentenceIndex = index;
    activeSentenceIndex = index;
    pausedSpokenOffset = spokenOffset;

    const sentence = sentences[index];
    updateCursorFromSpokenPos(sentence, spokenOffset, 0, {
      smoothCursor: true,
      allowAutoScroll: true,
      forceAutoScroll: true
    });

    if (index >= 1) {
      saveReadingBookmark(index);
    }

    if (settings.engine === 'openai') {
      speakSentenceAi(index);
    } else {
      speakSentenceNative(index, spokenOffset);
    }
  }

  async function startReading(docOrText, opts = {}) {
    stopReading(true);
    dismissResumeToast();
    hideSelectionBubble();

    if (opts.settings) {
      settings = Settings ? Settings.normalizeSettings({ ...settings, ...opts.settings }) : { ...settings, ...opts.settings };
    } else if (opts.rate || opts.voiceName) {
      settings = {
        ...settings,
        rate: opts.rate || settings.rate,
        selectedVoice: opts.voiceName || settings.selectedVoice
      };
    }

    if (opts.isXPlan && docOrText && docOrText.bodyDoc) {
      const splitOpts = {
        cleanUrls: settings.cleanUrls,
        cleanCitations: settings.cleanCitations
      };
      const bodySentences = TextEngine.splitDocIntoSentences(docOrText.bodyDoc, splitOpts);
      const belowSentences = docOrText.belowDoc && docOrText.belowDoc.text
        ? TextEngine.splitDocIntoSentences(docOrText.belowDoc, splitOpts)
        : [];
      sentences = bodySentences.concat(belowSentences);
      pauseAfterIndex = docOrText.shouldPauseAfterBody && bodySentences.length > 0 && belowSentences.length > 0
        ? bodySentences.length - 1
        : -1;
    } else {
      sentences = TextEngine.splitDocIntoSentences(docOrText, {
        cleanUrls: settings.cleanUrls,
        cleanCitations: settings.cleanCitations
      });
      pauseAfterIndex = -1;
    }
    awaitingContinueConfirm = false;

    if (sentences.length === 0) {
      showTransientNotice('未检测到可朗读的文字');
      return false;
    }

    currentReadingSource = opts.source || 'article';
    readingStartUrl = TextEngine ? TextEngine.normalizePageUrl(window.location.href) : window.location.href.split('#')[0];

    let startIdx = 0;
    if (opts.resumeBookmark) {
      const bm = opts.resumeBookmark;
      if (bm.snippet) {
        const hitIdx = sentences.findIndex(s => s.text.startsWith(bm.snippet.slice(0, 18)));
        if (hitIdx >= 0) {
          startIdx = hitIdx;
        } else if (typeof bm.sentenceIndex === 'number') {
          startIdx = Math.max(0, Math.min(sentences.length - 1, bm.sentenceIndex));
        }
      } else if (typeof bm.sentenceIndex === 'number') {
        startIdx = Math.max(0, Math.min(sentences.length - 1, bm.sentenceIndex));
      }
    }

    state = 'playing';
    lastUserScrollTime = -Infinity;
    lastAutoScrollTime = -Infinity;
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

    if (activeEngineInSentence === 'openai') {
      safeSendRuntimeMessage({ type: 'BG_OFFSCREEN_PAUSE' });
    } else {
      // 采用取消并记录精确偏移的方式替代不可靠的 speechSynthesis.pause()
      currentUtterance = null;
      if (utteranceTiming && utteranceTiming.pausedAt === 0) {
        utteranceTiming.pausedAt = performance.now();
      }
      try {
        speechSynthesis.cancel();
      } catch (_) {}
    }

    updateCapsuleView();
    renderReadingOverlay({ smoothCursor: false, allowAutoScroll: false });
    notifyBackgroundUpdate();
  }

  async function resumeReading() {
    if (state !== 'paused') return;
    const wasConfirming = awaitingContinueConfirm;
    awaitingContinueConfirm = false;
    state = 'playing';
    updateCapsuleView();
    renderReadingOverlay({ smoothCursor: false, allowAutoScroll: false });
    notifyBackgroundUpdate();

    if (!wasConfirming && activeEngineInSentence === 'openai' && settings.engine === 'openai') {
      const res = await safeSendRuntimeMessage({
        type: 'BG_OFFSCREEN_RESUME',
        rate: settings.rate
      });
      if (!res || !res.ok) {
        speakSentence(sentenceIndex, 0);
      }
    } else {
      // 从暂停前的精确字符位置无缝续读（或在正文读完确认后开始朗读下方内容）
      speakSentence(sentenceIndex, wasConfirming ? 0 : pausedSpokenOffset);
    }
  }

  function togglePauseResume() {
    if (state === 'playing') {
      pauseReading();
    } else if (state === 'paused') {
      resumeReading();
    }
  }

  function seekToSentence(index, spokenOffset = 0) {
    if (sentences.length === 0) return;
    const clamped = Math.max(0, Math.min(sentences.length - 1, index));
    awaitingContinueConfirm = false;
    if (pauseAfterIndex >= 0 && clamped > pauseAfterIndex) {
      pauseAfterIndex = -1;
    }
    if (activeEngineInSentence === 'openai') {
      safeSendRuntimeMessage({ type: 'BG_OFFSCREEN_STOP' });
    }
    state = 'playing';
    lastUserScrollTime = -Infinity;
    speakSentence(clamped, spokenOffset);
  }

  function prevSentence() {
    if (sentences.length === 0) return;
    seekToSentence(Math.max(0, sentenceIndex - 1), 0);
  }

  function nextSentence() {
    if (sentences.length === 0) return;
    seekToSentence(Math.min(sentences.length - 1, sentenceIndex + 1), 0);
  }

  function stopReading(silent = false, fromBackground = false) {
    stopFallbackTracker();
    utteranceTiming = null;
    currentUtterance = null;
    const wasPlayingAi = activeEngineInSentence === 'openai';

    try {
      speechSynthesis.cancel();
    } catch (_) {}

    if (wasPlayingAi && !fromBackground) {
      safeSendRuntimeMessage({ type: 'BG_OFFSCREEN_STOP' });
    }

    state = 'idle';
    sentences = [];
    sentenceIndex = 0;
    activeSentenceIndex = -1;
    activeSpokenIndex = 0;
    pausedSpokenOffset = 0;
    pauseAfterIndex = -1;
    awaitingContinueConfirm = false;
    destroyOverlay();

    if (!silent) {
      removeCapsule();
    }
    if (!silent && !fromBackground) {
      safeSendRuntimeMessage({ type: 'TAB_SESSION_STOP' });
    }
  }

  // 实时应用新设置（语速/语音/引擎/聚光灯/划词气泡）
  function applyLiveSettingsChange(nextSettings) {
    const prev = settings;
    settings = Settings ? Settings.normalizeSettings(nextSettings) : { ...settings, ...nextSettings };

    if (!settings.selectionBubble) {
      hideSelectionBubble();
    }

    if (state === 'idle') return;

    const rateChanged = Math.abs(prev.rate - settings.rate) > 0.01;
    const voiceChanged = prev.selectedVoice !== settings.selectedVoice || prev.autoDetectLanguage !== settings.autoDetectLanguage;
    const engineChanged = prev.engine !== settings.engine ||
      prev.aiBaseUrl !== settings.aiBaseUrl ||
      prev.aiVoice !== settings.aiVoice ||
      prev.aiModel !== settings.aiModel;
    const spotlightChanged = prev.spotlightMode !== settings.spotlightMode;

    if (spotlightChanged) {
      renderReadingOverlay({ smoothCursor: false, allowAutoScroll: false });
    }

    updateCapsuleView();

    if (state === 'playing') {
      if (engineChanged) {
        if (activeEngineInSentence === 'openai') {
          safeSendRuntimeMessage({ type: 'BG_OFFSCREEN_STOP' });
        }
        speakSentence(sentenceIndex, settings.engine === 'native' ? activeSpokenIndex : 0);
      } else if (activeEngineInSentence === 'native' && (rateChanged || voiceChanged)) {
        // 原生语音从当前词无缝切到新语速/新语音
        speakSentence(sentenceIndex, activeSpokenIndex);
      }
      // AI 语音仅改语速时由 background -> offscreen 实时调 playbackRate，无需中断句子
    }
  }

  // ========== 消息监听 ==========

  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
      if (!request || !request.type) return false;

      switch (request.type) {
        case 'GET_SELECTED_TEXT': {
          const selectedText = window.getSelection().toString().trim();
          sendResponse({ text: selectedText });
          break;
        }

        case 'EXTRACT_ARTICLE_FOR_QUEUE': {
          const doc = extractArticleDoc();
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
          const doc = extractSelectionDoc();
          if (doc && doc.text) {
            startReading(doc, {
              source: 'selection',
              settings: request.settings,
              rate: request.rate,
              voiceName: request.voiceName
            }).then(ok => sendResponse({ ok }));
          } else {
            sendResponse({ ok: false });
          }
          return true;
        }

        case 'READ_PAGE': {
          exitPickMode();
          const xPlan = isXSite() ? extractXPostReadingPlan(null) : null;
          if (xPlan) {
            startReading(xPlan, {
              source: 'article',
              isXPlan: true,
              settings: request.settings,
              rate: request.rate,
              voiceName: request.voiceName
            }).then(ok => sendResponse({ ok }));
            return true;
          }
          const articleDoc = extractArticleDoc();
          startReading(articleDoc, {
            source: 'article',
            settings: request.settings,
            rate: request.rate,
            voiceName: request.voiceName
          }).then(ok => sendResponse({ ok }));
          return true;
        }

        case 'COPY_X_POST': {
          copyXPostBody(null).then(res => sendResponse(res));
          return true;
        }

        case 'START_PICK_MODE': {
          enterPickMode({
            settings: request.settings,
            rate: request.rate,
            voiceName: request.voiceName
          });
          sendResponse({ ok: true });
          break;
        }

        case 'READ_FROM_LAST_CONTEXT': {
          exitPickMode();
          let point = lastContextPoint;
          if (!point) {
            const sel = window.getSelection();
            if (sel && sel.anchorNode) {
              point = { node: sel.anchorNode, offset: sel.anchorOffset || 0 };
            }
          }
          if (point) {
            const xPlan = isXSite() ? extractXPostReadingPlan(point) : null;
            if (xPlan) {
              startReading(xPlan, {
                source: 'point',
                isXPlan: true,
                settings: request.settings,
                rate: request.rate,
                voiceName: request.voiceName
              }).then(ok => sendResponse({ ok }));
              return true;
            }
            const doc = extractDocFromPoint(point);
            if (doc && doc.text) {
              startReading(doc, {
                source: 'point',
                settings: request.settings,
                rate: request.rate,
                voiceName: request.voiceName
              }).then(ok => sendResponse({ ok }));
              return true;
            }
            sendResponse({ ok: false });
          } else {
            enterPickMode({
              settings: request.settings,
              rate: request.rate,
              voiceName: request.voiceName
            });
            sendResponse({ ok: true, mode: 'pick' });
          }
          break;
        }

        case 'PAUSE':
          pauseReading();
          sendResponse({ ok: true });
          break;

        case 'RESUME':
          resumeReading();
          sendResponse({ ok: true });
          break;

        case 'STOP':
          exitPickMode();
          stopReading(false, false);
          sendResponse({ ok: true });
          break;

        case 'STOP_FROM_BG':
          exitPickMode();
          stopReading(false, true);
          sendResponse({ ok: true });
          break;

        case 'SEEK_TO':
          seekToSentence(request.index || 0, 0);
          sendResponse({ ok: true });
          break;

        case 'SETTINGS_UPDATED':
          if (request.settings) {
            applyLiveSettingsChange(request.settings);
          }
          sendResponse({ ok: true });
          break;

        case 'SHOW_NOTICE':
          if (request.message) {
            showTransientNotice(request.message);
          }
          sendResponse({ ok: true });
          break;

        // 来自 Offscreen -> Background 的 AI 音频实时进度，驱动精准跟随光标
        case 'AI_AUDIO_PROGRESS': {
          if (
            state === 'playing' &&
            activeEngineInSentence === 'openai' &&
            request.sessionId === activeSessionId &&
            request.index === sentenceIndex &&
            sentences[sentenceIndex]
          ) {
            const sentence = sentences[sentenceIndex];
            const duration = request.duration || 0;
            if (duration > 0 && sentence.totalWeight > 0) {
              const ratio = Math.max(0, Math.min(0.995, (request.currentTime || 0) / duration));
              const targetWeight = ratio * sentence.totalWeight;
              let nextSpokenIdx = TextEngine.findCharIndexForWeight(sentence.charWeights, 0, targetWeight);
              while (
                nextSpokenIdx + 1 < sentence.spokenText.length &&
                /\s/.test(sentence.spokenText[nextSpokenIdx])
              ) {
                nextSpokenIdx++;
              }
              if (nextSpokenIdx !== activeSpokenIndex) {
                updateCursorFromSpokenPos(sentence, nextSpokenIdx, 0, {
                  smoothCursor: true,
                  allowAutoScroll: true
                });
              }
            }
          }
          sendResponse({ ok: true });
          break;
        }

        case 'AI_AUDIO_ENDED': {
          if (
            state === 'playing' &&
            activeEngineInSentence === 'openai' &&
            request.sessionId === activeSessionId &&
            request.index === sentenceIndex
          ) {
            advanceAfterSentence(sentenceIndex);
          }
          sendResponse({ ok: true });
          break;
        }

        case 'AI_AUDIO_ERROR': {
          if (
            state === 'playing' &&
            activeEngineInSentence === 'openai' &&
            request.sessionId === activeSessionId &&
            request.index === sentenceIndex
          ) {
            if (settings.aiFallbackToNative) {
              showTransientNotice('AI 音频播放异常，已切换系统语音');
              speakSentenceNative(sentenceIndex, 0);
            } else {
              advanceAfterSentence(sentenceIndex);
            }
          }
          sendResponse({ ok: true });
          break;
        }

        case 'GET_STATE':
          sendResponse({
            state,
            pickModeActive,
            sentenceIndex,
            totalSentences: sentences.length,
            engine: activeEngineInSentence
          });
          break;
      }
      return true;
    });
  }

  window.addEventListener('beforeunload', () => {
    if (xFabCheckTimer) {
      clearInterval(xFabCheckTimer);
      xFabCheckTimer = null;
    }
    exitPickMode();
    hideSelectionBubble();
    dismissResumeToast();
    removeXQuickCopyFab();
    stopReading(true, false);
  });

  initSettings();
})();
