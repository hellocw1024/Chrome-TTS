/**
 * [INPUT]: 依赖 globalThis.TTSSettings、globalThis.TTSDomUtils 与 globalThis.TTSAdapters
 * [OUTPUT]: 导出 globalThis.TTSUi（Shadow DOM 灵动岛胶囊、双向倍速细滑块、正文暂停确认条、划词气泡、点选横幅、断点续听与站点快捷复制按钮）
 * [POS]: content/ 交互界面层，将所有可交互控件隔离在独立 Shadow DOM 内免受宿主 CSS 污染
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

(function (root) {
  'use strict';

  const Settings = root.TTSSettings;
  const Dom = root.TTSDomUtils;
  const Adapters = root.TTSAdapters;

  let uiHost = null;
  let uiShadow = null;
  let capsuleEl = null;
  let capsuleCollapsed = false;
  let capsuleCustomPos = null;
  let ratePopoverOpen = false;
  let rateWheelLastAt = 0;

  let bubbleEl = null;
  let pickBannerEl = null;
  let noticeEl = null;
  let noticeTimer = null;
  let resumeToastEl = null;
  let resumeToastTimer = null;
  let copyFabEl = null;

  let handlers = {};

  const SHADOW_STYLES = `
    :host {
      all: initial;
      position: fixed;
      inset: 0;
      z-index: 2147483647;
      pointer-events: none;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    * { box-sizing: border-box; }
    button:focus { outline: none; }
    button:focus-visible { outline: 2px solid #1a73e8; outline-offset: 2px; }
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
    .capsule.custom-pos { bottom: auto; transform: none; }
    .cap-top { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .drag-handle { cursor: grab; color: #94a3b8; padding: 2px 3px; font-size: 14px; line-height: 1; flex-shrink: 0; }
    .drag-handle:active { cursor: grabbing; }
    .cap-controls { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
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
    .icon-btn:hover { background: rgba(15, 23, 42, 0.08); }
    .capsule.dark .icon-btn:hover { background: rgba(255, 255, 255, 0.12); }
    .icon-btn.primary { background: #1a73e8; color: #fff; width: 30px; height: 30px; border-radius: 50%; }
    .icon-btn.primary:hover { background: #1557b0; }
    .icon-btn.paused-primary { background: #d97706; color: #fff; }
    .icon-btn.active { background: rgba(26, 115, 232, 0.16); color: #1a73e8; }
    .capsule.dark .icon-btn.active { background: rgba(96, 165, 250, 0.24); color: #93c5fd; }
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
    .capsule.dark .pill-btn { border-color: rgba(255, 255, 255, 0.18); background: rgba(255, 255, 255, 0.08); }
    .pill-btn:hover { background: rgba(26, 115, 232, 0.14); border-color: rgba(26, 115, 232, 0.45); }
    .pill-btn.ai-active { background: rgba(124, 58, 237, 0.14); color: #7c3aed; border-color: rgba(124, 58, 237, 0.35); }
    .capsule.dark .pill-btn.ai-active { background: rgba(167, 139, 250, 0.22); color: #c4b5fd; }
    .pill-btn.ms-active { background: rgba(2, 132, 199, 0.14); color: #0284c7; border-color: rgba(2, 132, 199, 0.35); }
    .capsule.dark .pill-btn.ms-active { background: rgba(56, 189, 248, 0.22); color: #7dd3fc; }

    /* 双向倍速步进胶囊 + 上弹细滑块 */
    .rate-wrap { position: relative; display: inline-flex; align-items: center; }
    .rate-stepper {
      display: inline-flex;
      align-items: center;
      height: 24px;
      border-radius: 999px;
      border: 1px solid rgba(15, 23, 42, 0.14);
      background: rgba(15, 23, 42, 0.04);
      overflow: hidden;
    }
    .capsule.dark .rate-stepper { border-color: rgba(255, 255, 255, 0.18); background: rgba(255, 255, 255, 0.08); }
    .rate-step-btn, .rate-val-btn {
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
    .rate-step-btn { width: 20px; font-size: 13px; font-weight: 600; line-height: 1; }
    .rate-step-btn:hover:not(:disabled), .rate-val-btn:hover, .rate-val-btn.open {
      background: rgba(26, 115, 232, 0.14);
      color: #1a73e8;
    }
    .capsule.dark .rate-step-btn:hover:not(:disabled), .capsule.dark .rate-val-btn:hover, .capsule.dark .rate-val-btn.open {
      background: rgba(96, 165, 250, 0.22);
      color: #93c5fd;
    }
    .rate-step-btn:disabled { opacity: 0.32; cursor: not-allowed; }
    .rate-val-btn {
      padding: 0 5px;
      min-width: 40px;
      font-size: 11px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      border-left: 1px solid rgba(15, 23, 42, 0.09);
      border-right: 1px solid rgba(15, 23, 42, 0.09);
    }
    .capsule.dark .rate-val-btn { border-color: rgba(255, 255, 255, 0.12); }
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
    .rate-popover[hidden] { display: none; }
    .capsule.dark .rate-popover {
      background: rgba(24, 28, 38, 0.97);
      color: #f1f5f9;
      border-color: rgba(255, 255, 255, 0.14);
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.5);
    }
    .rate-pop-head { display: flex; align-items: center; justify-content: space-between; font-size: 11px; }
    .rate-pop-title { font-weight: 600; opacity: 0.85; }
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
    .capsule.dark .rate-reset-btn { border-color: rgba(255, 255, 255, 0.18); }
    .rate-reset-btn:hover { border-color: #1a73e8; color: #1a73e8; }
    .rate-slider { width: 100%; height: 4px; accent-color: #1a73e8; cursor: pointer; margin: 2px 0; }

    .cap-text-wrap { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
    .cap-sentence { font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; opacity: 0.92; }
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
    .cap-progress-row { display: flex; align-items: center; gap: 8px; }
    .progress-track {
      flex: 1;
      height: 5px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.10);
      cursor: pointer;
      position: relative;
      overflow: hidden;
    }
    .capsule.dark .progress-track { background: rgba(255, 255, 255, 0.14); }
    .progress-fill { height: 100%; width: 0%; border-radius: 999px; background: linear-gradient(90deg, #1a73e8, #3b82f6); transition: width 150ms ease-out; }
    .capsule.paused .progress-fill { background: #d97706; }
    .orb-dot { width: 9px; height: 9px; border-radius: 50%; background: #1a73e8; box-shadow: 0 0 0 3px rgba(26, 115, 232, 0.22); }
    .capsule.paused .orb-dot { background: #d97706; box-shadow: 0 0 0 3px rgba(217, 119, 6, 0.22); }
    .orb-label { font-size: 12px; font-weight: 500; white-space: nowrap; }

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
    .cap-confirm-bar[hidden] { display: none; }
    .capsule.dark .cap-confirm-bar { background: rgba(217, 119, 6, 0.20); border-color: rgba(251, 191, 36, 0.35); }
    .cap-confirm-msg { font-weight: 500; color: #92400e; }
    .capsule.dark .cap-confirm-msg { color: #fde68a; }
    .cap-confirm-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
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
    .confirm-primary-btn:hover { background: #1557b0; }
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
    .capsule.dark .confirm-stop-btn { border-color: rgba(255, 255, 255, 0.22); }
    .confirm-stop-btn:hover { background: rgba(15, 23, 42, 0.06); }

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
    .sel-bubble:hover { background: #1a73e8; transform: translateY(-1px); }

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
    .banner-btn:hover { background: rgba(255, 255, 255, 0.28); }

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
    .toast-center { right: auto; left: 50%; bottom: 84px; transform: translateX(-50%); }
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
    .toast-action:hover { background: #1557b0; }
    .toast-close {
      appearance: none;
      border: none;
      background: transparent;
      color: #94a3b8;
      cursor: pointer;
      font-size: 14px;
      padding: 0 2px;
    }
    .toast-close:hover { color: #fff; }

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
    .x-copy-fab:hover { border-color: #1a73e8; color: #1a73e8; transform: translateY(-1px); }
    .x-copy-fab.dark:hover { border-color: #60a5fa; color: #93c5fd; }
  `;

  function setHandlers(h) {
    handlers = h || {};
  }

  function ensureHost() {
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

  function formatRateLabel(val) {
    return Settings && Settings.formatRate ? Settings.formatRate(val) : `${Number(val || 1).toFixed(2).replace(/0$/, '')}x`;
  }

  function applyCapsulePosition() {
    if (!capsuleEl) return;
    if (capsuleCustomPos) {
      const rect = capsuleEl.getBoundingClientRect();
      const maxL = Math.max(8, window.innerWidth - Math.max(rect.width, 160) - 8);
      const maxT = Math.max(8, window.innerHeight - Math.max(rect.height, 44) - 8);
      capsuleEl.classList.add('custom-pos');
      capsuleEl.style.left = `${Math.max(8, Math.min(maxL, capsuleCustomPos.left))}px`;
      capsuleEl.style.top = `${Math.max(8, Math.min(maxT, capsuleCustomPos.top))}px`;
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
      capsuleCustomPos = { left: originLeft + (e.clientX - startX), top: originTop + (e.clientY - startY) };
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

  function buildCapsuleStructure() {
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
        buildCapsuleStructure();
        if (handlers.onRequestRefresh) handlers.onRequestRefresh();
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
    prevBtn.addEventListener('click', (e) => { e.stopPropagation(); handlers.onPrev && handlers.onPrev(); });

    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'icon-btn primary';
    playBtn.dataset.role = 'toggle';
    playBtn.title = '暂停 / 继续 (Space)';
    playBtn.textContent = '⏸';
    playBtn.addEventListener('click', (e) => { e.stopPropagation(); handlers.onTogglePause && handlers.onTogglePause(); });

    const nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'icon-btn';
    nextBtn.title = '下一句 (→)';
    nextBtn.textContent = '⏭';
    nextBtn.addEventListener('click', (e) => { e.stopPropagation(); handlers.onNext && handlers.onNext(); });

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

    const adapter = Adapters && Adapters.getActiveAdapter();
    if (adapter && typeof adapter.extractBodyText === 'function') {
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'icon-btn';
      copyBtn.dataset.role = 'copy-x';
      copyBtn.title = adapter.capsuleCopyTitle || '复制正文';
      copyBtn.textContent = '📋';
      copyBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        handlers.onCopyAdapterBody && handlers.onCopyAdapterBody();
      });
      rightActions.appendChild(copyBtn);
    }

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
      handlers.onStepRate && handlers.onStepRate(e.deltaY < 0 ? 1 : -1);
    }, { passive: false });

    const rateDecBtn = document.createElement('button');
    rateDecBtn.type = 'button';
    rateDecBtn.className = 'rate-step-btn';
    rateDecBtn.dataset.role = 'rate-dec';
    rateDecBtn.title = '减速 ([)';
    rateDecBtn.textContent = '−';
    rateDecBtn.addEventListener('click', (e) => { e.stopPropagation(); handlers.onStepRate && handlers.onStepRate(-1); });

    const rateValBtn = document.createElement('button');
    rateValBtn.type = 'button';
    rateValBtn.className = 'rate-val-btn';
    rateValBtn.dataset.role = 'rate';
    rateValBtn.title = '点击展开精调滑块 · 双击重置 1.0x · 滚轮双向换档';
    rateValBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      ratePopoverOpen = !ratePopoverOpen;
      handlers.onRequestRefresh && handlers.onRequestRefresh();
    });
    rateValBtn.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      ratePopoverOpen = false;
      handlers.onSetRate && handlers.onSetRate(1.0, false);
    });

    const rateIncBtn = document.createElement('button');
    rateIncBtn.type = 'button';
    rateIncBtn.className = 'rate-step-btn';
    rateIncBtn.dataset.role = 'rate-inc';
    rateIncBtn.title = '加速 (])';
    rateIncBtn.textContent = '+';
    rateIncBtn.addEventListener('click', (e) => { e.stopPropagation(); handlers.onStepRate && handlers.onStepRate(1); });

    rateStepper.appendChild(rateDecBtn);
    rateStepper.appendChild(rateValBtn);
    rateStepper.appendChild(rateIncBtn);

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
    resetBtn.addEventListener('click', (e) => { e.stopPropagation(); handlers.onSetRate && handlers.onSetRate(1.0, false); });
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
      handlers.onSetRate && handlers.onSetRate(parseFloat(e.target.value), true);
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
    engineBtn.addEventListener('click', (e) => { e.stopPropagation(); handlers.onToggleEngine && handlers.onToggleEngine(); });

    const spotlightBtn = document.createElement('button');
    spotlightBtn.type = 'button';
    spotlightBtn.className = 'icon-btn';
    spotlightBtn.dataset.role = 'spotlight';
    spotlightBtn.title = '开关专注聚光灯模式';
    spotlightBtn.textContent = '◐';
    spotlightBtn.addEventListener('click', (e) => { e.stopPropagation(); handlers.onToggleSpotlight && handlers.onToggleSpotlight(); });

    const panelBtn = document.createElement('button');
    panelBtn.type = 'button';
    panelBtn.className = 'icon-btn';
    panelBtn.title = '打开实时文稿与播客队列侧边栏';
    panelBtn.textContent = '☰';
    panelBtn.addEventListener('click', (e) => { e.stopPropagation(); handlers.onOpenSidePanel && handlers.onOpenSidePanel(); });

    const collapseBtn = document.createElement('button');
    collapseBtn.type = 'button';
    collapseBtn.className = 'icon-btn';
    collapseBtn.title = '折叠为迷你圆球';
    collapseBtn.textContent = '—';
    collapseBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      ratePopoverOpen = false;
      capsuleCollapsed = true;
      buildCapsuleStructure();
      handlers.onRequestRefresh && handlers.onRequestRefresh();
      applyCapsulePosition();
    });

    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.className = 'icon-btn';
    stopBtn.title = '停止朗读 (Esc)';
    stopBtn.textContent = '✕';
    stopBtn.addEventListener('click', (e) => { e.stopPropagation(); handlers.onStop && handlers.onStop(); });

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
      const rect = track.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
      handlers.onSeekRatio && handlers.onSeekRatio(ratio);
    });

    const confirmBar = document.createElement('div');
    confirmBar.className = 'cap-confirm-bar';
    confirmBar.dataset.role = 'confirm-bar';
    confirmBar.hidden = true;

    const confirmMsg = document.createElement('span');
    confirmMsg.className = 'cap-confirm-msg';
    confirmMsg.dataset.role = 'confirm-msg';
    confirmMsg.textContent = '📌 贴文正文已朗读完毕';

    const confirmActions = document.createElement('div');
    confirmActions.className = 'cap-confirm-actions';

    const continueBtn = document.createElement('button');
    continueBtn.type = 'button';
    continueBtn.className = 'confirm-primary-btn';
    continueBtn.dataset.role = 'confirm-continue';
    continueBtn.textContent = '继续朗读下方内容';
    continueBtn.addEventListener('click', (e) => { e.stopPropagation(); handlers.onConfirmContinue && handlers.onConfirmContinue(); });

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'confirm-stop-btn';
    cancelBtn.dataset.role = 'confirm-stop';
    cancelBtn.textContent = '停止';
    cancelBtn.addEventListener('click', (e) => { e.stopPropagation(); handlers.onStop && handlers.onStop(); });

    confirmActions.appendChild(continueBtn);
    confirmActions.appendChild(cancelBtn);
    confirmBar.appendChild(confirmMsg);
    confirmBar.appendChild(confirmActions);

    progressRow.appendChild(track);
    capsuleEl.appendChild(confirmBar);
    capsuleEl.appendChild(topRow);
    capsuleEl.appendChild(progressRow);
  }

  function ensureCapsule() {
    const shadow = ensureHost();
    if (capsuleEl && capsuleEl.isConnected) return capsuleEl;
    capsuleEl = document.createElement('div');
    capsuleEl.className = 'capsule';
    capsuleEl.setAttribute('role', 'region');
    capsuleEl.setAttribute('aria-label', '网页朗读控制器');
    shadow.appendChild(capsuleEl);
    buildCapsuleStructure();
    applyCapsulePosition();
    return capsuleEl;
  }

  function removeCapsule() {
    ratePopoverOpen = false;
    if (capsuleEl && capsuleEl.parentNode) {
      capsuleEl.parentNode.removeChild(capsuleEl);
    }
    capsuleEl = null;
  }

  function expandCapsuleIfCollapsed() {
    if (!capsuleCollapsed) return;
    capsuleCollapsed = false;
    buildCapsuleStructure();
    applyCapsulePosition();
  }

  function updateCapsule(vm) {
    if (!vm || vm.state === 'idle' || vm.total === 0) {
      removeCapsule();
      return;
    }

    ensureCapsule();
    removeCopyFab();
    capsuleEl.classList.toggle('dark', Boolean(vm.isDark));
    capsuleEl.classList.toggle('paused', vm.state === 'paused');

    if (capsuleCollapsed) {
      const orbLabel = capsuleEl.querySelector('[data-role="orb-label"]');
      if (orbLabel) {
        orbLabel.textContent = `${vm.state === 'paused' ? '已暂停' : '朗读中'} ${vm.index + 1}/${vm.total}`;
      }
      return;
    }

    const toggleBtn = capsuleEl.querySelector('[data-role="toggle"]');
    const sentenceLine = capsuleEl.querySelector('[data-role="sentence"]');
    const metaLine = capsuleEl.querySelector('[data-role="meta"]');
    const confirmBar = capsuleEl.querySelector('[data-role="confirm-bar"]');
    const confirmMsg = capsuleEl.querySelector('[data-role="confirm-msg"]');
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
      toggleBtn.textContent = vm.state === 'paused' ? '▶' : '⏸';
      toggleBtn.classList.toggle('paused-primary', vm.state === 'paused');
    }
    if (sentenceLine) sentenceLine.textContent = vm.currentText || '';
    if (confirmBar) confirmBar.hidden = !vm.awaitingContinueConfirm;
    if (confirmMsg && vm.pauseBannerMessage) confirmMsg.textContent = vm.pauseBannerMessage;
    if (metaLine) {
      const statusTxt = vm.awaitingContinueConfirm
        ? '正文已读完·等待确认'
        : (vm.state === 'paused' ? '已暂停' : '朗读中');
      const langTag = vm.lang === 'en' ? 'EN' : '中';
      metaLine.textContent = `${statusTxt} · ${vm.index + 1}/${vm.total} · 剩 ${vm.remainingText} · ${langTag}`;
      metaLine.title = '提示：朗读中可按 Alt+单击 或双击网页任意文字位置直接跳转';
    }

    const minRate = (Settings && Settings.MIN_RATE) || 0.5;
    const maxRate = (Settings && Settings.MAX_RATE) || 2.5;
    const rateLabel = formatRateLabel(vm.rate);
    if (rateBtn) {
      rateBtn.textContent = rateLabel;
      rateBtn.classList.toggle('open', ratePopoverOpen);
    }
    if (rateDecBtn) rateDecBtn.disabled = vm.rate <= minRate + 0.01;
    if (rateIncBtn) rateIncBtn.disabled = vm.rate >= maxRate - 0.01;
    if (ratePopover) ratePopover.hidden = !ratePopoverOpen;
    if (ratePopTitle) ratePopTitle.textContent = `语速 ${rateLabel}`;
    if (rateSlider) rateSlider.value = String(vm.rate);

    if (engineBtn) {
      const eng = vm.engine || (vm.isAi ? 'openai' : 'native');
      engineBtn.textContent = Settings && Settings.getEngineLabel ? Settings.getEngineLabel(eng) : (vm.isAi ? 'AI 语音' : '系统语音');
      engineBtn.classList.toggle('ai-active', eng === 'openai');
      engineBtn.classList.toggle('ms-active', eng === 'azure');
    }
    if (spotlightBtn) spotlightBtn.classList.toggle('active', Boolean(vm.spotlightMode));
    if (progressFill) {
      const pct = vm.total > 0 ? Math.min(100, Math.round(((vm.index + 1) / vm.total) * 100)) : 0;
      progressFill.style.width = `${pct}%`;
    }
  }

  function isRatePopoverOpen() {
    return ratePopoverOpen;
  }

  function closeRatePopover() {
    if (!ratePopoverOpen) return false;
    ratePopoverOpen = false;
    handlers.onRequestRefresh && handlers.onRequestRefresh();
    return true;
  }

  function handleDocumentMouseDown(e) {
    if (e.target && Dom.isOwnUiElement(e.target)) {
      if (ratePopoverOpen && capsuleEl) {
        const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
        const rateWrap = capsuleEl.querySelector('[data-role="rate-wrap"]');
        if (rateWrap && !path.includes(rateWrap)) {
          closeRatePopover();
        }
      }
      return true;
    }
    closeRatePopover();
    hideSelectionBubble();
    return false;
  }

  function showNotice(message, durationMs = 2600) {
    const shadow = ensureHost();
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
      if (noticeEl && noticeEl.parentNode) noticeEl.parentNode.removeChild(noticeEl);
      noticeEl = null;
      noticeTimer = null;
    }, durationMs);
  }

  function hideSelectionBubble() {
    if (bubbleEl && bubbleEl.parentNode) bubbleEl.parentNode.removeChild(bubbleEl);
    bubbleEl = null;
  }

  function showSelectionBubble(anchorRect, onReadSelection) {
    const shadow = ensureHost();
    if (!bubbleEl || !bubbleEl.isConnected) {
      bubbleEl = document.createElement('button');
      bubbleEl.type = 'button';
      bubbleEl.className = 'sel-bubble';
      bubbleEl.textContent = '🔊 朗读';
      bubbleEl.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
      bubbleEl.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        hideSelectionBubble();
        onReadSelection && onReadSelection();
      });
      shadow.appendChild(bubbleEl);
    }
    const topCandidate = anchorRect.top - 38;
    const top = topCandidate >= 8 ? topCandidate : Math.min(window.innerHeight - 40, anchorRect.bottom + 8);
    const left = Math.max(8, Math.min(window.innerWidth - 96, anchorRect.left + anchorRect.width / 2 - 40));
    bubbleEl.style.top = `${Math.round(top)}px`;
    bubbleEl.style.left = `${Math.round(left)}px`;
  }

  function showPickBanner(onCancel) {
    hidePickBanner();
    const shadow = ensureHost();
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
      onCancel && onCancel();
    });

    pickBannerEl.appendChild(msg);
    pickBannerEl.appendChild(cancelBtn);
    shadow.appendChild(pickBannerEl);
  }

  function hidePickBanner() {
    if (pickBannerEl && pickBannerEl.parentNode) pickBannerEl.parentNode.removeChild(pickBannerEl);
    pickBannerEl = null;
  }

  function dismissResumeToast() {
    if (resumeToastTimer) {
      clearTimeout(resumeToastTimer);
      resumeToastTimer = null;
    }
    if (resumeToastEl && resumeToastEl.parentNode) resumeToastEl.parentNode.removeChild(resumeToastEl);
    resumeToastEl = null;
  }

  function showResumeToast(pct, onResume) {
    const shadow = ensureHost();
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
      onResume && onResume();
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
  }

  function removeCopyFab() {
    if (copyFabEl && copyFabEl.parentNode) copyFabEl.parentNode.removeChild(copyFabEl);
    copyFabEl = null;
  }

  function updateCopyFab(visible, onCopy) {
    const adapter = Adapters && Adapters.getActiveAdapter();
    if (!visible || !adapter || !Adapters.shouldShowCopyFab()) {
      removeCopyFab();
      return;
    }
    const shadow = ensureHost();
    if (!copyFabEl || !copyFabEl.isConnected) {
      copyFabEl = document.createElement('button');
      copyFabEl.type = 'button';
      copyFabEl.className = 'x-copy-fab';
      copyFabEl.title = adapter.fabTitle || '一键复制正文';
      copyFabEl.textContent = adapter.fabLabel || '📋 复制正文';
      copyFabEl.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        onCopy && onCopy();
      });
      shadow.appendChild(copyFabEl);
    }
    copyFabEl.classList.toggle('dark', Dom.detectDarkSurface(document.body));
  }

  root.TTSUi = {
    setHandlers,
    updateCapsule,
    removeCapsule,
    expandCapsuleIfCollapsed,
    applyCapsulePosition,
    isRatePopoverOpen,
    closeRatePopover,
    handleDocumentMouseDown,
    showNotice,
    showSelectionBubble,
    hideSelectionBubble,
    showPickBanner,
    hidePickBanner,
    showResumeToast,
    dismissResumeToast,
    updateCopyFab,
    removeCopyFab
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
