// sidepanel.js - 实时同步文稿（点击即跳转）与跨页「稍后收听」播客队列

(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const Settings = window.TTSSettings;
  const TextEngine = window.TTSTextEngine;

  let currentSession = null;
  let currentSettings = Settings ? { ...Settings.DEFAULT_SETTINGS } : { rate: 1.0, engine: 'native' };
  let queueItems = [];
  let renderedSessionId = -1;
  let renderedSentenceCount = -1;
  let lastAutoScrolledIndex = -1;
  let ratePopoverOpen = false;
  let rateWheelLastAt = 0;
  let rateSliderDebounce = null;

  function sendBg(msg) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        resolve(resp || null);
      });
    });
  }

  function showQueueNotice(text) {
    const el = $('queueNotice');
    el.textContent = text;
    el.hidden = false;
    setTimeout(() => {
      el.hidden = true;
    }, 3000);
  }

  function formatHost(url) {
    try {
      return new URL(url).hostname.replace(/^www\./, '');
    } catch (_) {
      return '';
    }
  }

  // ---------- Tab 切换 ----------

  document.querySelectorAll('.sp-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      document.querySelectorAll('.sp-tab').forEach(b => b.classList.toggle('active', b === btn));
      $('panelTranscript').classList.toggle('active', target === 'transcript');
      $('panelQueue').classList.toggle('active', target === 'queue');
    });
  });

  // ---------- 渲染实时文稿 ----------

  function renderTranscript(session) {
    const listEl = $('transcriptList');
    const emptyEl = $('transcriptEmpty');
    const sourceBar = $('sourceBar');

    const hasSentences = session && session.state !== 'idle' && Array.isArray(session.sentences) && session.sentences.length > 0;
    if (!hasSentences) {
      listEl.innerHTML = '';
      sourceBar.hidden = true;
      emptyEl.hidden = false;
      renderedSessionId = -1;
      renderedSentenceCount = -1;
      lastAutoScrolledIndex = -1;
      return;
    }

    emptyEl.hidden = true;
    sourceBar.hidden = false;
    $('sourceTitle').textContent = session.title || '当前文章';
    const modeLabel = session.mode === 'queue' ? '播客队列后台播放' : '网页实时同步';
    $('sourceSub').textContent = `${modeLabel} · 共 ${session.sentences.length} 句${session.errorMessage ? ' · ' + session.errorMessage : ''}`;

    // 仅当会话或句数变化时重建列表，提高滚动性能
    if (renderedSessionId !== session.sessionId || renderedSentenceCount !== session.sentences.length) {
      renderedSessionId = session.sessionId;
      renderedSentenceCount = session.sentences.length;
      lastAutoScrolledIndex = -1;
      listEl.innerHTML = '';

      const frag = document.createDocumentFragment();
      session.sentences.forEach((text, idx) => {
        const item = document.createElement('div');
        item.className = 'sp-sentence';
        item.dataset.idx = String(idx);

        const num = document.createElement('span');
        num.className = 'sp-sent-idx';
        num.textContent = `${idx + 1}.`;

        const body = document.createElement('span');
        body.textContent = text;

        item.appendChild(num);
        item.appendChild(body);
        item.addEventListener('click', () => {
          sendBg({ type: 'BG_SEEK', index: idx });
        });
        frag.appendChild(item);
      });
      listEl.appendChild(frag);
    }

    const activeIdx = Math.max(0, Math.min(session.sentences.length - 1, session.currentIndex || 0));
    const children = listEl.children;
    for (let i = 0; i < children.length; i++) {
      const isAct = i === activeIdx;
      children[i].classList.toggle('active', isAct);
      children[i].classList.toggle('paused', isAct && session.state === 'paused');
    }

    if (activeIdx !== lastAutoScrolledIndex && children[activeIdx]) {
      lastAutoScrolledIndex = activeIdx;
      children[activeIdx].scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  // ---------- 渲染稍后收听播客队列 ----------

  function renderQueue() {
    $('queueCount').textContent = String(queueItems.length);
    const listEl = $('queueList');
    const emptyEl = $('queueEmpty');

    if (queueItems.length === 0) {
      listEl.innerHTML = '';
      emptyEl.hidden = false;
      return;
    }

    emptyEl.hidden = true;
    listEl.innerHTML = '';
    const frag = document.createDocumentFragment();

    queueItems.forEach((item, idx) => {
      const isPlayingThis = currentSession &&
        currentSession.mode === 'queue' &&
        currentSession.queueItemId === item.id &&
        currentSession.state !== 'idle';

      const card = document.createElement('div');
      card.className = 'sp-queue-item';
      if (isPlayingThis) card.classList.add('playing');
      if (item.finished) card.classList.add('finished');

      const head = document.createElement('div');
      head.className = 'sp-q-head';

      const title = document.createElement('div');
      title.className = 'sp-q-title';
      title.textContent = item.title || '未命名文章';
      title.addEventListener('click', () => {
        sendBg({ type: 'QUEUE_PLAY_ITEM', itemId: item.id });
      });

      const playBtn = document.createElement('button');
      playBtn.type = 'button';
      playBtn.className = 'sp-mini-btn';
      playBtn.textContent = isPlayingThis && currentSession.state === 'playing' ? '暂停' : '播放';
      playBtn.addEventListener('click', () => {
        if (isPlayingThis && currentSession.state === 'playing') {
          sendBg({ type: 'BG_PAUSE' });
        } else if (isPlayingThis && currentSession.state === 'paused') {
          sendBg({ type: 'BG_RESUME' });
        } else {
          sendBg({ type: 'QUEUE_PLAY_ITEM', itemId: item.id });
        }
      });

      head.appendChild(title);
      head.appendChild(playBtn);

      const meta = document.createElement('div');
      meta.className = 'sp-q-meta';

      const total = item.sentences ? item.sentences.length : 0;
      const host = formatHost(item.url);
      const statusStr = isPlayingThis
        ? (currentSession.state === 'paused' ? '已暂停' : '播放中')
        : (item.finished ? '已完成' : `进度 ${(item.currentIndex || 0) + 1}/${total}`);

      const infoSpan = document.createElement('span');
      infoSpan.textContent = `${host ? host + ' · ' : ''}${statusStr}`;

      const actions = document.createElement('div');
      actions.className = 'sp-q-actions';

      const upBtn = document.createElement('button');
      upBtn.type = 'button';
      upBtn.className = 'sp-mini-btn';
      upBtn.textContent = '↑';
      upBtn.title = '上移';
      upBtn.disabled = idx === 0;
      upBtn.addEventListener('click', () => sendBg({ type: 'QUEUE_MOVE_ITEM', itemId: item.id, direction: -1 }));

      const downBtn = document.createElement('button');
      downBtn.type = 'button';
      downBtn.className = 'sp-mini-btn';
      downBtn.textContent = '↓';
      downBtn.title = '下移';
      downBtn.disabled = idx === queueItems.length - 1;
      downBtn.addEventListener('click', () => sendBg({ type: 'QUEUE_MOVE_ITEM', itemId: item.id, direction: 1 }));

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'sp-mini-btn danger';
      delBtn.textContent = '✕';
      delBtn.title = '移出队列';
      delBtn.addEventListener('click', () => sendBg({ type: 'QUEUE_REMOVE_ITEM', itemId: item.id }));

      actions.appendChild(upBtn);
      actions.appendChild(downBtn);
      actions.appendChild(delBtn);

      meta.appendChild(infoSpan);
      meta.appendChild(actions);

      card.appendChild(head);
      card.appendChild(meta);
      frag.appendChild(card);
    });

    listEl.appendChild(frag);
  }

  // ---------- 渲染底部常驻播控条 ----------

  function renderPlayer(session) {
    const active = session && session.state !== 'idle' && session.sentences && session.sentences.length > 0;
    const isPlaying = active && session.state === 'playing';
    const isPaused = active && session.state === 'paused';

    $('spPrevBtn').disabled = !active;
    $('spPlayPauseBtn').disabled = !active;
    $('spNextBtn').disabled = !active;
    $('spStopBtn').disabled = !active;

    const pp = $('spPlayPauseBtn');
    pp.textContent = isPlaying ? '⏸' : '▶';
    pp.classList.toggle('paused-primary', isPaused);

    const rateVal = (active && session.rate) || currentSettings.rate || 1.0;
    const rateLabel = Settings.formatRate(rateVal);
    $('spRateBtn').textContent = rateLabel;
    $('spRateBtn').classList.toggle('open', ratePopoverOpen);
    $('spRateDecBtn').disabled = rateVal <= Settings.MIN_RATE + 0.01;
    $('spRateIncBtn').disabled = rateVal >= Settings.MAX_RATE - 0.01;
    $('spRatePopover').hidden = !ratePopoverOpen;
    $('spRatePopTitle').textContent = `语速 ${rateLabel}`;
    $('spRateSlider').value = String(rateVal);

    const eng = (active && session.engine) || currentSettings.engine || 'native';
    $('engineBadge').textContent = Settings && Settings.getEngineLabel ? Settings.getEngineLabel(eng) : (eng === 'openai' ? 'AI 语音' : '系统语音');

    if (active) {
      const total = session.sentences.length;
      const idx = Math.max(0, Math.min(total - 1, session.currentIndex || 0));
      const pct = Math.min(100, Math.round(((idx + 1) / total) * 100));
      $('progressFill').style.width = `${pct}%`;
      const rem = TextEngine ? TextEngine.formatDuration(session.remainingSeconds || 0) : '';
      $('spProgressText').textContent = `${idx + 1}/${total}${rem ? ' · 剩 ' + rem : ''}`;
    } else {
      $('progressFill').style.width = '0%';
      $('spProgressText').textContent = '就绪';
    }
  }

  function applySession(session) {
    currentSession = session;
    renderTranscript(session);
    renderQueue();
    renderPlayer(session);
  }

  // ---------- 事件绑定 ----------

  $('readCurrentTabBtn').addEventListener('click', async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id) return;
    const s = await Settings.loadSettings();
    try {
      await chrome.tabs.sendMessage(tab.id, { type: 'READ_PAGE', settings: s });
    } catch (_) {
      await chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: ['content.css'] });
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: Settings.CONTENT_SCRIPT_FILES
      });
      await chrome.tabs.sendMessage(tab.id, { type: 'READ_PAGE', settings: s });
    }
  });

  $('focusTabBtn').addEventListener('click', () => {
    sendBg({ type: 'BG_FOCUS_ACTIVE_TAB' });
  });

  $('addCurrentPageBtn').addEventListener('click', async () => {
    const res = await sendBg({ type: 'QUEUE_ADD_CURRENT_TAB' });
    if (res && res.ok) {
      queueItems = res.queue || queueItems;
      renderQueue();
      showQueueNotice(`已加入：${res.item.title.slice(0, 26)}`);
    } else {
      showQueueNotice((res && res.error) || '当前页面不支持加入队列');
    }
  });

  $('clearFinishedBtn').addEventListener('click', async () => {
    const res = await sendBg({ type: 'QUEUE_CLEAR_FINISHED' });
    if (res && res.ok) {
      queueItems = res.queue || [];
      renderQueue();
    }
  });

  $('spPrevBtn').addEventListener('click', () => sendBg({ type: 'BG_PREV' }));
  $('spNextBtn').addEventListener('click', () => sendBg({ type: 'BG_NEXT' }));
  $('spStopBtn').addEventListener('click', () => sendBg({ type: 'BG_STOP' }));
  $('spPlayPauseBtn').addEventListener('click', () => {
    if (!currentSession) return;
    if (currentSession.state === 'playing') {
      sendBg({ type: 'BG_PAUSE' });
    } else if (currentSession.state === 'paused') {
      sendBg({ type: 'BG_RESUME' });
    }
  });

  async function applySpRate(nextRate, { debounce = false } = {}) {
    const clamped = Settings.clampRate(nextRate);
    currentSettings = { ...currentSettings, rate: clamped };
    if (currentSession) currentSession = { ...currentSession, rate: clamped };
    renderPlayer(currentSession);

    const commit = async () => {
      const res = await sendBg({ type: 'BG_UPDATE_SETTINGS', patch: { rate: clamped } });
      if (res && res.settings) {
        currentSettings = res.settings;
        renderPlayer(currentSession);
      }
    };

    if (debounce) {
      if (rateSliderDebounce) clearTimeout(rateSliderDebounce);
      rateSliderDebounce = setTimeout(() => {
        rateSliderDebounce = null;
        commit();
      }, 120);
      return;
    }
    if (rateSliderDebounce) {
      clearTimeout(rateSliderDebounce);
      rateSliderDebounce = null;
    }
    await commit();
  }

  function stepSpRate(direction) {
    const curRate = (currentSession && currentSession.rate) || currentSettings.rate || 1.0;
    applySpRate(Settings.stepRate(curRate, direction));
  }

  $('spRateDecBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    stepSpRate(-1);
  });

  $('spRateIncBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    stepSpRate(1);
  });

  $('spRateBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    ratePopoverOpen = !ratePopoverOpen;
    renderPlayer(currentSession);
  });

  $('spRateBtn').addEventListener('dblclick', (e) => {
    e.stopPropagation();
    ratePopoverOpen = false;
    applySpRate(1.0);
  });

  $('spRateResetBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    applySpRate(1.0);
  });

  $('spRateSlider').addEventListener('input', (e) => {
    applySpRate(parseFloat(e.target.value), { debounce: true });
  });

  $('spRateStepper').addEventListener('wheel', (e) => {
    e.preventDefault();
    const now = performance.now();
    if (now - rateWheelLastAt < 120) return;
    rateWheelLastAt = now;
    stepSpRate(e.deltaY < 0 ? 1 : -1);
  }, { passive: false });

  document.addEventListener('mousedown', (e) => {
    if (ratePopoverOpen && !$('spRateWrap').contains(e.target)) {
      ratePopoverOpen = false;
      renderPlayer(currentSession);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && ratePopoverOpen) {
      ratePopoverOpen = false;
      renderPlayer(currentSession);
    }
  });

  $('progressTrack').addEventListener('click', (e) => {
    if (!currentSession || !currentSession.sentences || currentSession.sentences.length === 0) return;
    const rect = $('progressTrack').getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const target = Math.min(currentSession.sentences.length - 1, Math.floor(ratio * currentSession.sentences.length));
    sendBg({ type: 'BG_SEEK', index: target });
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg) return;
    if (msg.type === 'SESSION_STATE_CHANGED' && msg.session) {
      applySession(msg.session);
    } else if (msg.type === 'QUEUE_UPDATED' && Array.isArray(msg.queue)) {
      queueItems = msg.queue;
      renderQueue();
    }
  });

  async function init() {
    const [sessionRes, queueRes] = await Promise.all([
      sendBg({ type: 'BG_GET_SESSION' }),
      sendBg({ type: 'QUEUE_GET' })
    ]);
    if (sessionRes && sessionRes.settings) {
      currentSettings = sessionRes.settings;
    }
    if (queueRes && Array.isArray(queueRes.queue)) {
      queueItems = queueRes.queue;
    }
    applySession((sessionRes && sessionRes.session) || null);
  }

  init();
})();
