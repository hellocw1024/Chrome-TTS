/**
 * [INPUT]: 依赖 globalThis.TTSDomUtils 与浏览器 DOM Range / getClientRects API
 * [OUTPUT]: 导出 globalThis.TTSOverlay（只读句/词高亮层、聚光灯遮罩、深色背景检测与平滑自动滚动）
 * [POS]: content/ 视觉高亮渲染层，与宿主 DOM 零侵入解耦
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

(function (root) {
  'use strict';

  const Dom = root.TTSDomUtils;

  let overlayEl = null;
  let scrimTopEl = null;
  let scrimBottomEl = null;
  let sentenceLayerEl = null;
  let wordLayerEl = null;

  let lastAutoScrollTime = -Infinity;
  let lastUserScrollTime = -Infinity;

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

  function destroy() {
    if (overlayEl && overlayEl.parentNode) {
      overlayEl.parentNode.removeChild(overlayEl);
    }
    overlayEl = null;
    scrimTopEl = null;
    scrimBottomEl = null;
    sentenceLayerEl = null;
    wordLayerEl = null;
  }

  function markUserScrollIntent() {
    lastUserScrollTime = performance.now();
  }

  function resetScrollCooldown() {
    lastUserScrollTime = -Infinity;
    lastAutoScrollTime = -Infinity;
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

  function getAnchorInfoAtChar(sentence, charIndex, fallbackRects) {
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
              return { rect: r, anchorEl: span.node.parentElement };
            }
          }
        } catch (_) {}
      }
    }

    if (fallbackRects && fallbackRects.length > 0) {
      return { rect: fallbackRects[0], anchorEl: null };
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

  function updateSpotlightScrims(sentenceRects, spotlightMode) {
    if (!overlayEl || !scrimTopEl || !scrimBottomEl) return;
    const active = Boolean(spotlightMode) && sentenceRects.length > 0;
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

  function autoScrollIfNeeded(anchorInfo, force = false) {
    if (!anchorInfo || !anchorInfo.rect) return;
    const now = performance.now();
    if (now - lastUserScrollTime < 3000) return;
    if (!force && now - lastAutoScrollTime < 350) return;

    const r = anchorInfo.rect;
    const scrollContainer = anchorInfo.anchorEl ? findScrollContainer(anchorInfo.anchorEl) : null;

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

  function render({
    sentence,
    activeWordStart,
    activeWordLength,
    activeAnchorIndex,
    isPaused,
    spotlightMode,
    allowAutoScroll = false,
    forceAutoScroll = false
  }) {
    if (!sentence) {
      destroy();
      return { isDark: false };
    }

    if (!sentence.runs || sentence.runs.length === 0) {
      if (overlayEl) {
        renderRectsIntoLayer(sentenceLayerEl, [], '__tts-sentence-rect');
        renderRectsIntoLayer(wordLayerEl, [], '__tts-word-rect');
        updateSpotlightScrims([], false);
      }
      return { isDark: Dom.detectDarkSurface(document.body) };
    }

    ensureOverlay();

    const sentenceRects = getClientRectsForSlice(sentence.runs, 0, sentence.text.length);
    const wordEnd = Math.min(sentence.text.length, activeWordStart + Math.max(1, activeWordLength));
    const wordRects = getClientRectsForSlice(sentence.runs, activeWordStart, wordEnd);

    const anchorInfo = getAnchorInfoAtChar(
      sentence,
      activeAnchorIndex,
      wordRects.length > 0 ? wordRects : sentenceRects
    );

    const isDark = Dom.detectDarkSurface(anchorInfo && anchorInfo.anchorEl ? anchorInfo.anchorEl : document.body);
    overlayEl.classList.toggle('__tts-overlay-dark', isDark);
    overlayEl.classList.toggle('__tts-overlay-paused', Boolean(isPaused));

    renderRectsIntoLayer(sentenceLayerEl, sentenceRects, '__tts-sentence-rect');
    renderRectsIntoLayer(wordLayerEl, wordRects, '__tts-word-rect');
    updateSpotlightScrims(sentenceRects, spotlightMode);

    if (anchorInfo && allowAutoScroll && !isPaused) {
      autoScrollIfNeeded(anchorInfo, forceAutoScroll);
    }

    return { isDark };
  }

  root.TTSOverlay = {
    render,
    destroy,
    markUserScrollIntent,
    resetScrollCooldown
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
