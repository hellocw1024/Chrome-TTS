/**
 * [INPUT]: 依赖 globalThis.TTSDomUtils 与浏览器 DOM TreeWalker / Range API
 * [OUTPUT]: 导出 globalThis.TTSExtractor（正文智能评分、DOM 偏移映射提取、点选/选区提取、代码块清洗占位）
 * [POS]: content/ 正文提取层，为通用网页与站点适配器提供带精确 DOM runs 映射的 SourceDoc
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

(function (root) {
  'use strict';

  const Dom = root.TTSDomUtils;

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

  function scoreCandidate(el) {
    if (!Dom.isElementVisible(el) || Dom.isNoisyElement(el)) return -1;

    const rawText = (el.innerText || '').trim();
    if (rawText.length < 120) return -1;

    const blocks = el.querySelectorAll('p, h1, h2, h3, h4, li, blockquote');
    let blockTextLen = 0;
    let punctCount = 0;
    let substantialParagraphs = 0;

    if (blocks.length > 0) {
      blocks.forEach((b) => {
        if (!Dom.isElementVisible(b) || Dom.isNoisyElement(b)) return;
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
    el.querySelectorAll('a').forEach((a) => {
      if (Dom.isElementVisible(a)) {
        linkLen += (a.innerText || '').trim().length;
      }
    });
    const linkDensity = rawText.length > 0 ? Math.min(1, linkLen / rawText.length) : 0;

    let score = effectiveLen + punctCount * 16 + substantialParagraphs * 40;
    if (el.tagName === 'ARTICLE') score += 320;
    if (el.tagName === 'MAIN' || el.getAttribute('role') === 'main') score += 220;

    const idAndClass = `${el.id || ''} ${typeof el.className === 'string' ? el.className : ''}`;
    if (Dom.POSITIVE_CLASS_ID_RE.test(idAndClass)) score += 160;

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
      if (el && Dom.isElementVisible(el)) {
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
        if (!Dom.isElementVisible(child) || Dom.isNoisyElement(child)) continue;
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
      if (h && Dom.isElementVisible(h)) {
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

  function extractReadableDoc(container, startPoint = null, opts = {}) {
    if (!container) return { text: '', runs: [], codeNotices: [] };
    const codeBlockMode = opts.codeBlockMode || 'announce';

    const allowedAncestors = startPoint && startPoint.node
      ? Dom.getAncestorSet(startPoint.node, container)
      : null;

    let startTextNode = null;
    let startOffset = 0;

    if (startPoint && startPoint.node) {
      if (startPoint.node.nodeType === Node.TEXT_NODE && container.contains(startPoint.node)) {
        const rawText = startPoint.node.nodeValue || '';
        const rawOffset = Math.max(0, startPoint.offset || 0);
        const tail = rawText.slice(rawOffset).trim();
        const isTrailingPunctOnly = !tail || /^[。！？!?；;，,.\s]+$/.test(tail);
        if (
          isTrailingPunctOnly &&
          Number.isFinite(startPoint.clientX) &&
          Number.isFinite(startPoint.clientY)
        ) {
          const r = document.createRange();
          r.selectNodeContents(startPoint.node);
          const rects = r.getClientRects();
          let clickedRightMargin = false;
          for (let k = 0; k < rects.length; k++) {
            const rect = rects[k];
            if (startPoint.clientY >= rect.top - 5 && startPoint.clientY <= rect.bottom + 5 && startPoint.clientX > rect.right + 10) {
              clickedRightMargin = true;
              break;
            }
          }
          startTextNode = startPoint.node;
          startOffset = clickedRightMargin ? 0 : rawOffset;
        } else {
          startTextNode = startPoint.node;
          startOffset = rawOffset;
        }
      } else if (
        Number.isFinite(startPoint.clientX) &&
        Number.isFinite(startPoint.clientY) &&
        typeof Dom.resolveStartPointByCoords === 'function'
      ) {
        const resolved = Dom.resolveStartPointByCoords(container, startPoint.clientX, startPoint.clientY);
        if (resolved && resolved.node) {
          startTextNode = resolved.node;
          startOffset = Math.max(0, resolved.offset || 0);
        }
      }

      if (!startTextNode && startPoint.node.nodeType === Node.ELEMENT_NODE) {
        const offset = Math.max(0, startPoint.offset || 0);
        const children = startPoint.node.childNodes;
        if (offset > 0 && offset < children.length) {
          const child = children[offset];
          if (child.nodeType === Node.TEXT_NODE && child.nodeValue && child.nodeValue.trim()) {
            startTextNode = child;
            startOffset = 0;
          } else if (child.nodeType === Node.ELEMENT_NODE) {
            startTextNode = findFirstTextNodeInOrAfter(child, container);
            startOffset = 0;
          }
        } else if (offset > 0 && offset >= children.length) {
          const cw = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
          let cn = cw.nextNode();
          while (cn) {
            if (cn.nodeValue && cn.nodeValue.trim()) {
              const pos = startPoint.node.compareDocumentPosition(cn);
              if ((pos & Node.DOCUMENT_POSITION_FOLLOWING) && !startPoint.node.contains(cn)) {
                startTextNode = cn;
                startOffset = 0;
                break;
              }
            }
            cn = cw.nextNode();
          }
        }
        if (!startTextNode) {
          startTextNode = findFirstTextNodeInOrAfter(startPoint.node, container);
          startOffset = 0;
        }
      } else if (!startTextNode && startPoint.node.nodeType === Node.TEXT_NODE) {
        startTextNode = startPoint.node;
        startOffset = Math.max(0, startPoint.offset || 0);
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
            if (Dom.isOwnUiElement(cur)) return NodeFilter.FILTER_REJECT;
            if (!Dom.isElementVisible(cur)) return NodeFilter.FILTER_REJECT;
            const inUserClickChain = allowedAncestors && allowedAncestors.has(cur);
            if (!inUserClickChain && Dom.isNoisyElement(cur)) {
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
            lastBlock = Dom.getClosestBlock(current, container);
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

      const preAncestor = current.parentElement && current.parentElement.closest
        ? current.parentElement.closest('pre')
        : null;
      const userExplicitlyInPre = preAncestor && allowedAncestors && allowedAncestors.has(preAncestor);

      if (preAncestor && !userExplicitlyInPre && codeBlockMode !== 'read') {
        if (codeBlockMode === 'skip') {
          current = walker.nextNode();
          continue;
        }
        if (codeBlockMode === 'announce') {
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
        const block = Dom.getClosestBlock(current, container);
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

  function extractArticleDoc(opts = {}) {
    const mainEl = findMainContentElement();
    const bodyDoc = extractReadableDoc(mainEl, null, opts);
    const titleEl = findArticleTitleElement(mainEl);

    if (titleEl) {
      const titleDoc = extractReadableDoc(titleEl, null, opts);
      if (titleDoc.text && !bodyDoc.text.startsWith(titleDoc.text)) {
        return concatDocsWithNewline(titleDoc, bodyDoc);
      }
    }
    return bodyDoc;
  }

  function extractDocFromPoint(point, opts = {}) {
    if (!point || !point.node) return { text: '', runs: [], codeNotices: [] };

    const mainEl = findMainContentElement();
    if (mainEl && mainEl.contains(point.node)) {
      const doc = extractReadableDoc(mainEl, point, opts);
      if (doc.text) return doc;
    }
    return extractReadableDoc(document.body, point, opts);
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
          const block = Dom.getClosestBlock(ancestor, document.body);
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
              if (Dom.isOwnUiElement(cur)) return NodeFilter.FILTER_REJECT;
              if (!Dom.isElementVisible(cur)) return NodeFilter.FILTER_REJECT;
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
          const block = Dom.getClosestBlock(current, document.body);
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

  root.TTSExtractor = {
    findMainContentElement,
    findArticleTitleElement,
    extractReadableDoc,
    concatDocsWithNewline,
    extractArticleDoc,
    extractDocFromPoint,
    extractSelectionDoc
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
