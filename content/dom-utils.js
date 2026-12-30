/**
 * [INPUT]: 依赖浏览器 DOM API、window.getComputedStyle 与 navigator.clipboard
 * [OUTPUT]: 导出 globalThis.TTSDomUtils（标签常量、可见性/噪声判定、深色背景检测、光标定位、Emoji 保真文本提取与剪贴板写入）
 * [POS]: content/ 底层共享工具模块，被 extractor、overlay、ui、adapters 与 content.js 共同依赖
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

(function (root) {
  'use strict';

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

  function getClosestBlock(node, rootEl) {
    let cur = node && node.nodeType === Node.ELEMENT_NODE ? node : node && node.parentElement;
    while (cur && cur !== rootEl) {
      if (BLOCK_TAGS.has(cur.tagName)) return cur;
      cur = cur.parentElement;
    }
    return rootEl;
  }

  function getAncestorSet(node, rootEl) {
    const set = new Set();
    let cur = node;
    while (cur && cur !== rootEl) {
      set.add(cur);
      cur = cur.parentNode;
    }
    if (rootEl) set.add(rootEl);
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
    if (el && el.nodeType === Node.ELEMENT_NODE) {
      const fg = parseRgba(window.getComputedStyle(el).color);
      if (fg) {
        const fgLum = (0.299 * fg.r + 0.587 * fg.g + 0.114 * fg.b) / 255;
        if (fgLum > 0.72) return true;
      }
    }
    return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  }

  function getCaretPoint(clientX, clientY) {
    if (typeof document.caretPositionFromPoint === 'function') {
      const pos = document.caretPositionFromPoint(clientX, clientY);
      if (pos && pos.offsetNode) {
        return { node: pos.offsetNode, offset: pos.offset || 0, clientX, clientY };
      }
    }
    if (typeof document.caretRangeFromPoint === 'function') {
      const range = document.caretRangeFromPoint(clientX, clientY);
      if (range && range.startContainer) {
        return { node: range.startContainer, offset: range.startOffset || 0, clientX, clientY };
      }
    }
    const el = document.elementFromPoint(clientX, clientY);
    if (el) return { node: el, offset: 0, clientX, clientY };
    return null;
  }

  function findCharOffsetByCoords(textNode, clientX, clientY) {
    const raw = textNode.nodeValue || '';
    const len = raw.length;
    if (len <= 1) return 0;

    const range = document.createRange();
    range.selectNodeContents(textNode);
    const fullRects = range.getClientRects();
    for (let k = 0; k < fullRects.length; k++) {
      const r = fullRects[k];
      if (clientY >= r.top - 5 && clientY <= r.bottom + 5 && clientX > r.right + 10) {
        return 0;
      }
    }

    let bestOffset = 0;
    let bestScore = Infinity;

    for (let i = 0; i < len; i++) {
      if (/\s/.test(raw[i])) continue;
      range.setStart(textNode, i);
      range.setEnd(textNode, i + 1);
      const rect = range.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) continue;

      const dy = clientY < rect.top ? (rect.top - clientY) : (clientY > rect.bottom ? (clientY - rect.bottom) : 0);
      const cx = (rect.left + rect.right) / 2;
      const dx = Math.abs(clientX - cx);
      const score = dy * 20 + dx;
      if (score < bestScore) {
        bestScore = score;
        bestOffset = i;
      }
    }
    return bestOffset;
  }

  function resolveStartPointByCoords(container, clientX, clientY) {
    if (!container || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;

    const walker = document.createTreeWalker(
      container,
      NodeFilter.SHOW_TEXT,
      {
        acceptNode(node) {
          if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
          let cur = node.parentElement;
          while (cur && cur !== container) {
            if (isOwnUiElement(cur) || !isElementVisible(cur)) return NodeFilter.FILTER_REJECT;
            cur = cur.parentElement;
          }
          return NodeFilter.FILTER_ACCEPT;
        }
      }
    );

    const range = document.createRange();
    let bestSameLine = null;
    let bestSameLineScore = Infinity;
    let firstBelow = null;
    let firstBelowTop = Infinity;

    let node = walker.nextNode();
    while (node) {
      range.selectNodeContents(node);
      const rects = range.getClientRects();
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        if (!r || (r.width === 0 && r.height === 0)) continue;

        if (clientY >= r.top - 5 && clientY <= r.bottom + 5) {
          const dx = clientX < r.left ? (r.left - clientX) : (clientX > r.right ? (clientX - r.right) : 0);
          if (dx < bestSameLineScore) {
            bestSameLineScore = dx;
            bestSameLine = node;
          }
        } else if (r.top > clientY + 5 && r.top < firstBelowTop) {
          firstBelowTop = r.top;
          firstBelow = node;
        }
      }
      node = walker.nextNode();
    }

    if (bestSameLine) {
      return { node: bestSameLine, offset: findCharOffsetByCoords(bestSameLine, clientX, clientY) };
    }
    if (firstBelow) {
      return { node: firstBelow, offset: 0 };
    }
    return null;
  }

  function extractCleanNodeTextWithEmoji(rootEl) {
    if (!rootEl) return '';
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

    walk(rootEl);
    return out
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n[ \t]+/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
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

  root.TTSDomUtils = {
    IGNORED_TAGS,
    BLOCK_TAGS,
    NOISY_CLASS_ID_RE,
    POSITIVE_CLASS_ID_RE,
    isOwnUiElement,
    isElementVisible,
    isNoisyElement,
    isEditableTarget,
    getClosestBlock,
    getAncestorSet,
    detectDarkSurface,
    getCaretPoint,
    resolveStartPointByCoords,
    extractCleanNodeTextWithEmoji,
    copyTextToClipboard
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
