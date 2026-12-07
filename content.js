// content.js - 在页面中运行的内容脚本

(function () {
  // 防止重复注入
  if (window.__ttsReaderInjected) return;
  window.__ttsReaderInjected = true;

  let state = 'idle'; // idle | playing | paused
  let currentUtterance = null;
  let sentenceIndex = 0;
  let sentences = [];
  let rate = 1.0;
  let selectedVoiceName = 'auto';

  // 记录最近一次右键点击位置，用于右键菜单「从此处开始往下朗读」
  let lastContextPoint = null;

  // 点选模式状态
  let pickModeActive = false;
  let pickModeOpts = {};
  let hoveredPickEl = null;

  // 朗读光标与高亮同步追踪状态
  let overlayEl = null;
  let sentenceLayerEl = null;
  let wordLayerEl = null;
  let cursorEl = null;

  let activeSentenceIndex = -1;
  let activeCursorIndex = 0;
  let activeWordStart = 0;
  let activeWordLength = 1;

  let layoutRafId = null;
  let fallbackRafId = null;
  let startSafeguardTimer = null;
  let trackerListenersAttached = false;
  let lastAutoScrollTime = -Infinity;
  let lastUserScrollTime = -Infinity;

  let estimatedMsPerUnit = 220; // rate=1.0 时每权重单位估算耗时（ms），会在朗读过程中自适应校准
  let utteranceTiming = null;

  const wordSegmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('zh', { granularity: 'word' })
    : null;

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

  const NOISY_CLASS_ID_RE = /\b(ads?|advert|advertisement|sidebar|side-bar|comment|comments|share|social|related|recommend|toolbar|menu|nav|navbar|breadcrumb|pagination|cookie|popup|modal|footer|header)\b/i;
  const POSITIVE_CLASS_ID_RE = /(article|post|entry|content|main|story|text|body|detail|markdown|rich_media_content)/i;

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

  // ========== 语音选择 ==========

  function getVoices() {
    return speechSynthesis.getVoices();
  }

  function pickBestChineseVoice() {
    const voices = getVoices();
    const zhVoices = voices.filter(v => v.lang.startsWith('zh'));
    if (zhVoices.length === 0) return null;

    const priority = [
      (v) => /enhanced|premium|neural/i.test(v.name),
      (v) => /siri/i.test(v.name),
      (v) => /tingting|xiaoxiao|yunjian|meijia|sin-ji/i.test(v.name),
      (v) => v.lang.includes('CN') || v.lang.includes('Hans'),
    ];

    for (const test of priority) {
      const found = zhVoices.find(test);
      if (found) return found;
    }

    return zhVoices[0];
  }

  function getSelectedVoice() {
    if (selectedVoiceName && selectedVoiceName !== 'auto') {
      const voices = getVoices();
      const found = voices.find(v => v.name === selectedVoiceName);
      if (found) return found;
    }
    return pickBestChineseVoice();
  }

  // ========== DOM 辅助 ==========

  function isOwnUiElement(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    return (
      el.id === '__tts_reader_indicator' ||
      el.id === '__tts_reader_pick_banner' ||
      el.id === '__tts_reader_overlay'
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

  // ========== 智能正文识别 ==========

  function scoreCandidate(el) {
    if (!isElementVisible(el) || isNoisyElement(el)) return -1;

    const rawText = (el.innerText || '').trim();
    if (rawText.length < 120) return -1;

    // 统计段落和文字密度
    const blocks = el.querySelectorAll('p, h1, h2, h3, h4, li, blockquote, pre');
    let blockTextLen = 0;
    let punctCount = 0;

    if (blocks.length > 0) {
      blocks.forEach(b => {
        if (!isElementVisible(b) || isNoisyElement(b)) return;
        const t = (b.innerText || '').trim();
        if (t.length >= 10) {
          blockTextLen += t.length;
          const matches = t.match(/[。！？，；,.!?]/g);
          if (matches) punctCount += matches.length;
        }
      });
    }

    const effectiveLen = blockTextLen > 80 ? blockTextLen : rawText.length;
    if (effectiveLen < 120) return -1;

    // 计算链接密度，过滤导航页/列表页
    let linkLen = 0;
    el.querySelectorAll('a').forEach(a => {
      if (isElementVisible(a)) {
        linkLen += (a.innerText || '').trim().length;
      }
    });
    const linkDensity = rawText.length > 0 ? Math.min(1, linkLen / rawText.length) : 0;

    let score = effectiveLen + punctCount * 15;

    if (el.tagName === 'ARTICLE') score += 300;
    if (el.tagName === 'MAIN' || el.getAttribute('role') === 'main') score += 200;

    const idAndClass = `${el.id || ''} ${typeof el.className === 'string' ? el.className : ''}`;
    if (POSITIVE_CLASS_ID_RE.test(idAndClass)) score += 150;

    if (linkDensity > 0.45) {
      score *= 0.2;
    } else {
      score *= (1 - linkDensity * 0.75);
    }

    return score;
  }

  function findMainContentElement() {
    // 1. 优先匹配常见网站的正文容器
    for (const selector of KNOWN_ARTICLE_SELECTORS) {
      const el = document.querySelector(selector);
      if (el && isElementVisible(el)) {
        const text = (el.innerText || '').trim();
        if (text.length >= 120) {
          return el;
        }
      }
    }

    // 2. 通用启发式评分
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

    // 3. 如果选中的是外层大容器，尝试收缩到内部更精准的正文子容器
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
          // 如果标题已在正文容器内，则不重复拼接
          if (mainEl && mainEl.contains(h)) return null;
          return h;
        }
      }
    }
    return null;
  }

  // 将文本节点片段规范化追加到 SourceDoc 构建器，同时保留精确的 DOM 节点与字符偏移映射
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

  // 从容器提取带 DOM 偏移映射的可读文档；如果提供了 startPoint ({ node, offset })，则从该光标位置开始往下提取
  function extractReadableDoc(container, startPoint = null) {
    if (!container) return { text: '', runs: [] };

    const allowedAncestors = startPoint && startPoint.node
      ? getAncestorSet(startPoint.node, container)
      : null;

    // 定位起始文本节点与偏移量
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
            // 如果用户明确点击在某个区域内，不因为噪声规则过滤掉用户主动点击的祖先链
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

    const builder = { text: '', runs: [] };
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
        // 如果 startTextNode 被过滤了（例如点在空白处），则从文档顺序中位于其后的第一个有效文本节点开始
        const pos = startTextNode.compareDocumentPosition(current);
        if (pos & Node.DOCUMENT_POSITION_FOLLOWING) {
          started = true;
        } else {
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

  function findFirstTextNodeInOrAfter(el, container) {
    const innerWalker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let n = innerWalker.nextNode();
    while (n) {
      if (n.nodeValue && n.nodeValue.trim()) return n;
      n = innerWalker.nextNode();
    }
    // 如果点击的元素内没有文本节点，找容器内其后的第一个文本节点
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
    // 英文单词中间点击时，回退到该单词开头，听感更自然
    while (i > 0 && /[A-Za-z0-9]/.test(str[i - 1]) && /[A-Za-z0-9]/.test(str[i])) {
      i--;
    }
    return i;
  }

  function concatDocsWithNewline(firstDoc, secondDoc) {
    if (!firstDoc || !firstDoc.text) return secondDoc || { text: '', runs: [] };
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
    return {
      text: `${firstDoc.text}\n${secondDoc.text}`,
      runs: mergedRuns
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
    if (!point || !point.node) return { text: '', runs: [] };

    const mainEl = findMainContentElement();
    // 如果光标位置在识别出的正文容器内，则顺着正文一直读到正文结尾（不误读页脚和评论区）
    if (mainEl && mainEl.contains(point.node)) {
      const doc = extractReadableDoc(mainEl, point);
      if (doc.text) return doc;
    }

    // 否则从光标位置一直读到页面末尾
    return extractReadableDoc(document.body, point);
  }

  function getRangeIntersectionWithTextNode(range, textNode) {
    const len = textNode.nodeValue ? textNode.nodeValue.length : 0;
    if (len === 0) return null;

    const nodeRange = document.createRange();
    nodeRange.selectNodeContents(textNode);

    // 文本节点完全在选区之前或之后
    if (range.compareBoundaryPoints(Range.START_TO_END, nodeRange) <= 0) return null;
    if (range.compareBoundaryPoints(Range.END_TO_START, nodeRange) >= 0) return null;

    const fromOffset = textNode === range.startContainer ? range.startOffset : 0;
    const toOffset = textNode === range.endContainer ? range.endOffset : len;
    if (fromOffset >= toOffset) return null;
    return { fromOffset, toOffset };
  }

  function extractSelectionDoc() {
    const sel = window.getSelection();
    if (!sel) return { text: '', runs: [] };

    const fallbackText = sel.toString().trim();
    if (sel.rangeCount === 0 || sel.isCollapsed) {
      return { text: fallbackText, runs: [] };
    }

    const builder = { text: '', runs: [] };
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
    return { text: fallbackText, runs: [] };
  }

  // ========== 光标定位与点选模式 ==========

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
    if (e.target && e.target.closest && e.target.closest('#__tts_reader_pick_banner')) {
      return;
    }

    e.preventDefault();
    e.stopPropagation();

    const point = getCaretPoint(e.clientX, e.clientY);
    const opts = { ...pickModeOpts };
    exitPickMode();

    const doc = extractDocFromPoint(point);
    if (doc && doc.text) {
      startReading(doc, opts);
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
    pickModeActive = true;
    pickModeOpts = opts;

    document.body.classList.add('__tts-pick-mode');

    const banner = document.createElement('div');
    banner.id = '__tts_reader_pick_banner';

    const msg = document.createElement('span');
    msg.textContent = '🎯 请在网页上点击要开始朗读的位置（将从光标处往下朗读）';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = '__tts-banner-btn';
    cancelBtn.textContent = '取消 (Esc)';
    cancelBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      exitPickMode();
    });

    banner.appendChild(msg);
    banner.appendChild(cancelBtn);
    document.body.appendChild(banner);

    document.addEventListener('mousemove', handlePickMouseMove, true);
    document.addEventListener('click', handlePickClick, true);
    document.addEventListener('keydown', handlePickKeyDown, true);
  }

  function exitPickMode() {
    if (!pickModeActive) return;
    pickModeActive = false;
    clearPickHover();
    document.body.classList.remove('__tts-pick-mode');

    const banner = document.getElementById('__tts_reader_pick_banner');
    if (banner && banner.parentNode) {
      banner.parentNode.removeChild(banner);
    }

    document.removeEventListener('mousemove', handlePickMouseMove, true);
    document.removeEventListener('click', handlePickClick, true);
    document.removeEventListener('keydown', handlePickKeyDown, true);
  }

  // 记录右键点击时的精确光标位置
  document.addEventListener('contextmenu', (e) => {
    lastContextPoint = getCaretPoint(e.clientX, e.clientY);
  }, true);

  // ========== 句子分割（保留 DOM 字符偏移映射） ==========

  function trimSliceRange(str, start, end) {
    let s = start;
    let e = end;
    while (s < e && /\s/.test(str[s])) s++;
    while (e > s && /\s/.test(str[e - 1])) e--;
    return { start: s, end: e };
  }

  function splitRangeByRegex(str, start, end, regex) {
    const slice = str.slice(start, end);
    const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`;
    const re = new RegExp(regex.source, flags);
    const parts = [];
    let last = 0;
    let match;

    while ((match = re.exec(slice)) !== null) {
      const idx = match.index;
      if (idx > last) {
        parts.push({ start: start + last, end: start + idx });
      }
      last = idx + match[0].length;
      if (match[0].length === 0) {
        re.lastIndex++;
      }
    }

    if (last < slice.length) {
      parts.push({ start: start + last, end });
    }
    return parts;
  }

  function splitLongRange(str, start, end, maxLen = 200) {
    const trimmed = trimSliceRange(str, start, end);
    if (trimmed.start >= trimmed.end) return [];
    if (trimmed.end - trimmed.start <= maxLen) return [trimmed];

    const subParts = splitRangeByRegex(str, trimmed.start, trimmed.end, /(?<=[，,、：:])/g);
    const result = [];
    let bufStart = -1;
    let bufEnd = -1;

    const flushBuf = () => {
      if (bufStart !== -1 && bufEnd > bufStart) {
        const clean = trimSliceRange(str, bufStart, bufEnd);
        if (clean.start < clean.end) result.push(clean);
      }
      bufStart = -1;
      bufEnd = -1;
    };

    for (const part of subParts) {
      const partLen = part.end - part.start;
      if (bufStart !== -1 && (part.end - bufStart) <= maxLen) {
        bufEnd = part.end;
      } else if (bufStart === -1 && partLen <= maxLen) {
        bufStart = part.start;
        bufEnd = part.end;
      } else {
        flushBuf();
        if (partLen > maxLen) {
          for (let i = part.start; i < part.end; i += maxLen) {
            const clean = trimSliceRange(str, i, Math.min(part.end, i + maxLen));
            if (clean.start < clean.end) result.push(clean);
          }
        } else {
          bufStart = part.start;
          bufEnd = part.end;
        }
      }
    }
    flushBuf();
    return result;
  }

  function sliceRuns(runs, sliceStart, sliceEnd) {
    if (!runs || runs.length === 0) return [];
    const sliced = [];

    for (const run of runs) {
      if (run.textEnd <= sliceStart) continue;
      if (run.textStart >= sliceEnd) break;

      const ovStart = Math.max(run.textStart, sliceStart);
      const ovEnd = Math.min(run.textEnd, sliceEnd);
      if (ovStart >= ovEnd) continue;

      let nodeStart = run.nodeStart;
      let nodeEnd = run.nodeEnd;
      if (!run.collapsed) {
        nodeStart = run.nodeStart + (ovStart - run.textStart);
        nodeEnd = run.nodeStart + (ovEnd - run.textStart);
      }

      sliced.push({
        textStart: ovStart - sliceStart,
        textEnd: ovEnd - sliceStart,
        node: run.node,
        nodeStart,
        nodeEnd,
        collapsed: run.collapsed
      });
    }
    return sliced;
  }

  function buildWordSegments(text) {
    const segments = [];
    if (wordSegmenter) {
      for (const item of wordSegmenter.segment(text)) {
        if (!item.segment) continue;
        segments.push({
          start: item.index,
          end: item.index + item.segment.length,
          isWordLike: Boolean(item.isWordLike)
        });
      }
      return segments;
    }

    const fallbackRe = /[A-Za-z0-9'-]+|[\u3400-\u9FFF\uF900-\uFAFF]|\s+|[^\s]/g;
    let m;
    while ((m = fallbackRe.exec(text)) !== null) {
      segments.push({
        start: m.index,
        end: m.index + m[0].length,
        isWordLike: /[A-Za-z0-9\u3400-\u9FFF\uF900-\uFAFF]/.test(m[0])
      });
    }
    return segments;
  }

  function getCharReadingWeight(ch) {
    if (!ch) return 0.5;
    if (/[\u3400-\u9FFF\uF900-\uFAFF]/.test(ch)) return 1.0;
    if (/[A-Za-z0-9]/.test(ch)) return 0.32;
    if (/[。！？!?…\.]/.test(ch)) return 1.7;
    if (/[，,、：:；;]/.test(ch)) return 1.1;
    if (/\s/.test(ch)) return 0.15;
    return 0.45;
  }

  function buildCharWeights(text) {
    const weights = new Float32Array(text.length + 1);
    let total = 0;
    for (let i = 0; i < text.length; i++) {
      weights[i] = total;
      total += getCharReadingWeight(text[i]);
    }
    weights[text.length] = total;
    return { charWeights: weights, totalWeight: total };
  }

  function splitDocIntoSentences(doc) {
    const text = typeof doc === 'string' ? doc : (doc && doc.text ? doc.text : '');
    const runs = typeof doc === 'string' ? [] : (doc && doc.runs ? doc.runs : []);
    if (!text.trim()) return [];

    const paraRanges = splitRangeByRegex(text, 0, text.length, /\n+/g);
    const result = [];

    for (const para of paraRanges) {
      const cleanPara = trimSliceRange(text, para.start, para.end);
      if (cleanPara.start >= cleanPara.end) continue;

      const sentenceRanges = splitRangeByRegex(
        text,
        cleanPara.start,
        cleanPara.end,
        /(?<=[。！？；…\!\?\;])|(?<=\.)\s+/g
      );

      for (const sRange of sentenceRanges) {
        const subRanges = splitLongRange(text, sRange.start, sRange.end);
        for (const r of subRanges) {
          const sentenceText = text.slice(r.start, r.end);
          if (!sentenceText) continue;
          const { charWeights, totalWeight } = buildCharWeights(sentenceText);
          result.push({
            text: sentenceText,
            runs: sliceRuns(runs, r.start, r.end),
            segments: buildWordSegments(sentenceText),
            charWeights,
            totalWeight
          });
        }
      }
    }
    return result;
  }

  // ========== 朗读同步高亮、跟随光标与自动滚动 ==========

  function ensureOverlay() {
    if (overlayEl && overlayEl.isConnected) return overlayEl;

    overlayEl = document.getElementById('__tts_reader_overlay');
    if (!overlayEl) {
      overlayEl = document.createElement('div');
      overlayEl.id = '__tts_reader_overlay';
      overlayEl.setAttribute('aria-hidden', 'true');

      sentenceLayerEl = document.createElement('div');
      wordLayerEl = document.createElement('div');
      cursorEl = document.createElement('div');
      cursorEl.id = '__tts_reader_cursor';

      overlayEl.appendChild(sentenceLayerEl);
      overlayEl.appendChild(wordLayerEl);
      overlayEl.appendChild(cursorEl);
      (document.body || document.documentElement).appendChild(overlayEl);
    } else {
      sentenceLayerEl = overlayEl.children[0];
      wordLayerEl = overlayEl.children[1];
      cursorEl = document.getElementById('__tts_reader_cursor');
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
    sentenceLayerEl = null;
    wordLayerEl = null;
    cursorEl = null;
    detachTrackerListeners();
  }

  function handleLayoutChange() {
    if (state === 'idle' || activeSentenceIndex < 0) return;
    if (layoutRafId !== null) return;
    layoutRafId = requestAnimationFrame(() => {
      layoutRafId = null;
      renderReadingOverlay({ smoothCursor: false, allowAutoScroll: false });
    });
  }

  function handleUserScrollIntent() {
    lastUserScrollTime = performance.now();
  }

  function attachTrackerListeners() {
    if (trackerListenersAttached) return;
    trackerListenersAttached = true;
    window.addEventListener('scroll', handleLayoutChange, { capture: true, passive: true });
    window.addEventListener('resize', handleLayoutChange, { passive: true });
    window.addEventListener('wheel', handleUserScrollIntent, { capture: true, passive: true });
    window.addEventListener('touchmove', handleUserScrollIntent, { capture: true, passive: true });
  }

  function detachTrackerListeners() {
    if (!trackerListenersAttached) return;
    trackerListenersAttached = false;
    window.removeEventListener('scroll', handleLayoutChange, { capture: true });
    window.removeEventListener('resize', handleLayoutChange);
    window.removeEventListener('wheel', handleUserScrollIntent, { capture: true });
    window.removeEventListener('touchmove', handleUserScrollIntent, { capture: true });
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
      } catch (_) {
        // 忽略动态变化导致的 Range 异常
      }
    }
    return rects;
  }

  function findNearestRunIndex(sentence, charIndex) {
    const text = sentence.text;
    const len = text.length;
    if (len === 0 || !sentence.runs || sentence.runs.length === 0) return -1;

    let idx = Math.max(0, Math.min(len - 1, charIndex));
    // 跳过空白，优先定位到当前或下一个可见字符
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
        } catch (_) {
          // 退回到词/句矩形
        }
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
      const safeTop = Math.max(cRect.top + 24, 72);
      const safeBottom = Math.min(cRect.bottom - 24, window.innerHeight - 80);
      if (r.top < safeTop || r.bottom > safeBottom) {
        const targetTop = Math.max(safeTop + 16, cRect.top + cRect.height * 0.35);
        scrollContainer.scrollBy({ top: r.top - targetTop, behavior: 'smooth' });
        lastAutoScrollTime = now;
      }
      return;
    }

    const safeTop = 72;
    const safeBottom = window.innerHeight - 80;
    if (r.top < safeTop || r.bottom > safeBottom) {
      const targetTop = Math.max(96, window.innerHeight * 0.35);
      window.scrollBy({ top: r.top - targetTop, behavior: 'smooth' });
      lastAutoScrollTime = now;
    }
  }

  function renderReadingOverlay({ smoothCursor = false, allowAutoScroll = false, forceAutoScroll = false } = {}) {
    if (state === 'idle' || activeSentenceIndex < 0 || !sentences[activeSentenceIndex]) {
      destroyOverlay();
      return;
    }

    const sentence = sentences[activeSentenceIndex];
    if (!sentence.runs || sentence.runs.length === 0) {
      if (overlayEl) {
        renderRectsIntoLayer(sentenceLayerEl, [], '__tts-sentence-rect');
        renderRectsIntoLayer(wordLayerEl, [], '__tts-word-rect');
        if (cursorEl) cursorEl.classList.remove('__tts-cursor-visible');
      }
      return;
    }

    ensureOverlay();
    attachTrackerListeners();

    const isPaused = state === 'paused';
    const wasCursorVisible = cursorEl.classList.contains('__tts-cursor-visible');
    overlayEl.classList.toggle('__tts-overlay-paused', isPaused);
    cursorEl.classList.toggle('__tts-cursor-paused', isPaused);
    cursorEl.classList.toggle('__tts-cursor-smooth', Boolean(smoothCursor && wasCursorVisible));

    const sentenceRects = getClientRectsForSlice(sentence.runs, 0, sentence.text.length);
    const wordEnd = Math.min(sentence.text.length, activeWordStart + Math.max(1, activeWordLength));
    const wordRects = getClientRectsForSlice(sentence.runs, activeWordStart, wordEnd);

    renderRectsIntoLayer(sentenceLayerEl, sentenceRects, '__tts-sentence-rect');
    renderRectsIntoLayer(wordLayerEl, wordRects, '__tts-word-rect');

    const cursorInfo = getCursorInfoAtChar(
      sentence,
      activeCursorIndex,
      wordRects.length > 0 ? wordRects : sentenceRects
    );

    if (cursorInfo) {
      const inViewport =
        cursorInfo.y + cursorInfo.height >= -8 &&
        cursorInfo.y <= window.innerHeight + 8 &&
        cursorInfo.x >= -8 &&
        cursorInfo.x <= window.innerWidth + 8;

      cursorEl.style.transform = `translate3d(${Math.round(cursorInfo.x)}px, ${Math.round(cursorInfo.y)}px, 0)`;
      cursorEl.style.height = `${Math.round(cursorInfo.height)}px`;
      cursorEl.classList.toggle('__tts-cursor-visible', inViewport);

      if (allowAutoScroll && state === 'playing') {
        autoScrollIfNeeded(cursorInfo, forceAutoScroll);
      }
    } else {
      cursorEl.classList.remove('__tts-cursor-visible');
    }
  }

  // 解析某字符位置对应的词区间，用于高亮当前朗读词
  function resolveWordSpan(sentence, charIndex, explicitLength = 0) {
    const text = sentence.text;
    const len = text.length;
    if (len === 0) return { start: 0, length: 0 };

    let idx = Math.max(0, Math.min(len - 1, charIndex));

    if (explicitLength > 0) {
      const clampedLen = Math.min(len - idx, explicitLength);
      return { start: idx, length: Math.max(1, clampedLen) };
    }

    while (idx + 1 < len && /\s/.test(text[idx])) idx++;

    if (sentence.segments && sentence.segments.length > 0) {
      for (const seg of sentence.segments) {
        if (idx >= seg.start && idx < seg.end) {
          return { start: seg.start, length: Math.max(1, seg.end - seg.start) };
        }
      }
    }

    // 兜底：英文扩展至完整单词，中文按单字
    if (/[A-Za-z0-9]/.test(text[idx])) {
      let s = idx;
      let e = idx + 1;
      while (s > 0 && /[A-Za-z0-9'-]/.test(text[s - 1])) s--;
      while (e < len && /[A-Za-z0-9'-]/.test(text[e])) e++;
      return { start: s, length: e - s };
    }
    return { start: idx, length: 1 };
  }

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
  }

  function findCharIndexForWeight(charWeights, minIdx, targetWeight) {
    const maxChar = charWeights.length - 2; // charWeights.length === text.length + 1
    if (maxChar < 0) return 0;
    let lo = Math.max(0, Math.min(maxChar, minIdx));
    let hi = maxChar;
    let ans = lo;

    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (charWeights[mid] <= targetWeight) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  function startFallbackTracker(timing) {
    stopFallbackTracker();
    if (!timing || state !== 'playing' || currentUtterance !== timing.utterance) return;

    const tick = () => {
      fallbackRafId = null;
      if (state !== 'playing' || currentUtterance !== timing.utterance) return;

      const activeElapsed = getActiveElapsedMs(timing);
      const shouldEstimate = timing.hasAdvancedBoundary
        ? (activeElapsed - timing.lastBoundaryActiveMs > 1100)
        : (activeElapsed >= 280);

      if (shouldEstimate && timing.sentence.text.length > 0) {
        const msPerUnit = estimatedMsPerUnit / Math.max(0.5, rate);
        const deltaMs = Math.max(0, activeElapsed - timing.fallbackBaseActiveMs);
        const baseWeight = timing.sentence.charWeights[timing.fallbackBaseCharIndex] || 0;
        const targetWeight = baseWeight + deltaMs / msPerUnit;
        let nextCharIdx = findCharIndexForWeight(
          timing.sentence.charWeights,
          timing.fallbackBaseCharIndex,
          targetWeight
        );

        // 跳过纯空格，避免光标停在空白字符上
        while (
          nextCharIdx + 1 < timing.sentence.text.length &&
          /\s/.test(timing.sentence.text[nextCharIdx])
        ) {
          nextCharIdx++;
        }

        if (nextCharIdx !== activeCursorIndex) {
          activeCursorIndex = nextCharIdx;
          const span = resolveWordSpan(timing.sentence, nextCharIdx, 0);
          activeWordStart = span.start;
          activeWordLength = span.length;
          renderReadingOverlay({ smoothCursor: true, allowAutoScroll: true });
        }
      }

      fallbackRafId = requestAnimationFrame(tick);
    };

    fallbackRafId = requestAnimationFrame(tick);
  }

  function calibrateSpeechSpeed(timing) {
    if (!timing || !timing.speechStarted) return;
    const totalWeight = timing.sentence.totalWeight;
    if (totalWeight < 5) return;
    const activeElapsed = getActiveElapsedMs(timing);
    if (activeElapsed < 400) return;

    const observedBaseMsPerUnit = (activeElapsed * Math.max(0.5, rate)) / totalWeight;
    const clamped = Math.max(110, Math.min(420, observedBaseMsPerUnit));
    estimatedMsPerUnit = estimatedMsPerUnit * 0.65 + clamped * 0.35;
  }

  // ========== 朗读控制与浮条 ==========

  function ensureIndicator() {
    let indicator = document.getElementById('__tts_reader_indicator');
    if (!indicator) {
      indicator = document.createElement('div');
      indicator.id = '__tts_reader_indicator';

      const statusEl = document.createElement('span');
      statusEl.className = '__tts-ind-status';

      const textEl = document.createElement('span');
      textEl.className = '__tts-ind-text';

      const actionsEl = document.createElement('span');
      actionsEl.className = '__tts-ind-actions';

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = '__tts-banner-btn';
      toggleBtn.dataset.action = 'toggle';
      toggleBtn.textContent = '暂停';
      toggleBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (state === 'playing') {
          pauseReading();
        } else if (state === 'paused') {
          resumeReading();
        }
      });

      const stopBtn = document.createElement('button');
      stopBtn.type = 'button';
      stopBtn.className = '__tts-banner-btn';
      stopBtn.dataset.action = 'stop';
      stopBtn.textContent = '停止';
      stopBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        stopReading();
      });

      actionsEl.appendChild(toggleBtn);
      actionsEl.appendChild(stopBtn);

      indicator.appendChild(statusEl);
      indicator.appendChild(textEl);
      indicator.appendChild(actionsEl);
      document.body.appendChild(indicator);
    }
    return indicator;
  }

  function updateIndicator(index, active) {
    const indicator = ensureIndicator();
    const statusEl = indicator.querySelector('.__tts-ind-status');
    const textEl = indicator.querySelector('.__tts-ind-text');
    const toggleBtn = indicator.querySelector('[data-action="toggle"]');

    if (active) {
      statusEl.textContent = state === 'paused'
        ? `⏸ 已暂停 (${index + 1}/${sentences.length})`
        : `🔊 朗读中 (${index + 1}/${sentences.length})`;
      const currentText = (sentences[index] && sentences[index].text) || '';
      textEl.textContent = currentText.length > 60 ? currentText.slice(0, 60) + '...' : currentText;
      if (toggleBtn) {
        toggleBtn.textContent = state === 'paused' ? '继续' : '暂停';
      }
    } else if (index === sentences.length - 1) {
      statusEl.textContent = '✅ 朗读完成';
      textEl.textContent = '';
      setTimeout(() => {
        if (state === 'idle' && indicator.parentNode) {
          indicator.parentNode.removeChild(indicator);
        }
      }, 2000);
    }
  }

  function showTransientNotice(message) {
    const indicator = ensureIndicator();
    const statusEl = indicator.querySelector('.__tts-ind-status');
    const textEl = indicator.querySelector('.__tts-ind-text');
    statusEl.textContent = `ℹ️ ${message}`;
    textEl.textContent = '';
    setTimeout(() => {
      if (state === 'idle' && indicator.parentNode) {
        indicator.parentNode.removeChild(indicator);
      }
    }, 2500);
  }

  function speakSentence(index) {
    stopFallbackTracker();

    if (index >= sentences.length) {
      state = 'idle';
      utteranceTiming = null;
      activeSentenceIndex = -1;
      destroyOverlay();
      updateIndicator(sentences.length - 1, false);
      sentences = [];
      sentenceIndex = 0;
      currentUtterance = null;
      return;
    }

    sentenceIndex = index;
    const sentence = sentences[index];
    const text = sentence.text;
    const utterance = new SpeechSynthesisUtterance(text);

    const voice = getSelectedVoice();
    if (voice) {
      utterance.voice = voice;
      utterance.lang = voice.lang;
    }

    utterance.rate = rate;
    utterance.pitch = 1.0;

    // 初始化本句的光标位置与高亮
    activeSentenceIndex = index;
    activeCursorIndex = 0;
    const initialSpan = resolveWordSpan(sentence, 0, 0);
    activeWordStart = initialSpan.start;
    activeWordLength = initialSpan.length;

    const timing = {
      utterance,
      sentence,
      startedAt: performance.now(),
      speechStarted: false,
      pausedAt: 0,
      pausedTotalMs: 0,
      boundaryCount: 0,
      hasAdvancedBoundary: false,
      lastBoundaryActiveMs: 0,
      fallbackBaseCharIndex: 0,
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
      if (event && event.name && event.name !== 'word' && event.name !== 'sentence') {
        return;
      }
      if (!event || typeof event.charIndex !== 'number' || event.charIndex < 0) {
        return;
      }

      const idx = Math.max(0, Math.min(text.length - 1, event.charIndex));
      if (!timing.speechStarted) {
        timing.startedAt = performance.now();
        timing.speechStarted = true;
        startFallbackTracker(timing);
      }

      const activeElapsed = getActiveElapsedMs(timing);
      timing.boundaryCount++;
      if (idx > 0 || timing.boundaryCount >= 2) {
        timing.hasAdvancedBoundary = true;
      }
      timing.lastBoundaryActiveMs = activeElapsed;
      timing.fallbackBaseCharIndex = idx;
      timing.fallbackBaseActiveMs = activeElapsed;

      const explicitLen = typeof event.charLength === 'number' && event.charLength > 0
        ? event.charLength
        : 0;
      const span = resolveWordSpan(sentence, idx, explicitLen);
      activeCursorIndex = idx;
      activeWordStart = span.start;
      activeWordLength = span.length;

      renderReadingOverlay({ smoothCursor: true, allowAutoScroll: true });
    };

    utterance.onend = () => {
      if (state === 'playing' && currentUtterance === utterance) {
        calibrateSpeechSpeed(timing);
        speakSentence(index + 1);
      }
    };

    utterance.onerror = (event) => {
      if (event && (event.error === 'canceled' || event.error === 'interrupted')) {
        return;
      }
      if (state === 'playing' && currentUtterance === utterance) {
        speakSentence(index + 1);
      }
    };

    currentUtterance = utterance;
    updateIndicator(index, true);
    renderReadingOverlay({ smoothCursor: true, allowAutoScroll: true, forceAutoScroll: true });
    speechSynthesis.speak(utterance);

    // 某些语音引擎若延迟或未触发 onstart，兜底启动光标同步追踪
    startSafeguardTimer = setTimeout(() => {
      startSafeguardTimer = null;
      if (state === 'playing' && currentUtterance === utterance && !timing.speechStarted) {
        timing.startedAt = performance.now();
        timing.speechStarted = true;
        startFallbackTracker(timing);
      }
    }, 450);
  }

  function startReading(docOrText, opts = {}) {
    stopReading(true);

    rate = opts.rate || 1.0;
    selectedVoiceName = opts.voiceName || 'auto';

    sentences = splitDocIntoSentences(docOrText);
    if (sentences.length === 0) {
      showTransientNotice('未检测到可朗读的文字');
      return false;
    }

    state = 'playing';
    lastUserScrollTime = -Infinity;
    lastAutoScrollTime = -Infinity;
    speakSentence(0);
    return true;
  }

  function pauseReading() {
    if (state === 'playing') {
      speechSynthesis.pause();
      state = 'paused';
      if (utteranceTiming && utteranceTiming.pausedAt === 0) {
        utteranceTiming.pausedAt = performance.now();
      }
      stopFallbackTracker();
      updateIndicator(sentenceIndex, true);
      renderReadingOverlay({ smoothCursor: false, allowAutoScroll: false });
    }
  }

  function resumeReading() {
    if (state === 'paused') {
      speechSynthesis.resume();
      state = 'playing';
      if (utteranceTiming && utteranceTiming.pausedAt > 0) {
        utteranceTiming.pausedTotalMs += performance.now() - utteranceTiming.pausedAt;
        utteranceTiming.pausedAt = 0;
        startFallbackTracker(utteranceTiming);
      }
      updateIndicator(sentenceIndex, true);
      renderReadingOverlay({ smoothCursor: false, allowAutoScroll: false });
    }
  }

  function stopReading(silent = false) {
    stopFallbackTracker();
    utteranceTiming = null;
    currentUtterance = null;
    speechSynthesis.cancel();
    state = 'idle';
    sentences = [];
    sentenceIndex = 0;
    activeSentenceIndex = -1;
    destroyOverlay();

    if (!silent) {
      const indicator = document.getElementById('__tts_reader_indicator');
      if (indicator && indicator.parentNode) {
        indicator.parentNode.removeChild(indicator);
      }
    }
  }

  // ========== 消息监听 ==========

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    switch (request.type) {
      case 'GET_SELECTED_TEXT': {
        const selectedText = window.getSelection().toString().trim();
        sendResponse({ text: selectedText });
        break;
      }

      case 'PLAY_SELECTED': {
        const doc = extractSelectionDoc();
        const ok = doc && doc.text
          ? startReading(doc, { rate: request.rate, voiceName: request.voiceName })
          : false;
        sendResponse({ ok });
        break;
      }

      case 'READ_PAGE': {
        exitPickMode();
        const articleDoc = extractArticleDoc();
        const ok = startReading(articleDoc, { rate: request.rate, voiceName: request.voiceName });
        sendResponse({ ok });
        break;
      }

      case 'START_PICK_MODE': {
        enterPickMode({ rate: request.rate, voiceName: request.voiceName });
        sendResponse({ ok: true });
        break;
      }

      case 'READ_FROM_LAST_CONTEXT': {
        exitPickMode();
        let point = lastContextPoint;
        // 如果右键时脚本尚未注入，尝试退回到当前光标/选区位置
        if (!point) {
          const sel = window.getSelection();
          if (sel && sel.anchorNode) {
            point = { node: sel.anchorNode, offset: sel.anchorOffset || 0 };
          }
        }
        if (point) {
          const doc = extractDocFromPoint(point);
          const ok = doc && doc.text
            ? startReading(doc, { rate: request.rate, voiceName: request.voiceName })
            : false;
          sendResponse({ ok });
        } else {
          enterPickMode({ rate: request.rate, voiceName: request.voiceName });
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
        stopReading();
        sendResponse({ ok: true });
        break;

      case 'GET_STATE':
        sendResponse({ state, pickModeActive });
        break;
    }
    return true;
  });

  window.addEventListener('beforeunload', () => {
    exitPickMode();
    stopReading(true);
  });
})();
