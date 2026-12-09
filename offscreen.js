// offscreen.js - 离屏音频播放引擎（支持实时倍速、进度上报）与 HTML 正文提取

(function () {
  'use strict';

  const audio = document.getElementById('ttsAudio');
  let activeMeta = null; // { sessionId, index }
  let progressTimer = null;

  function stopProgressTimer() {
    if (progressTimer !== null) {
      clearInterval(progressTimer);
      progressTimer = null;
    }
  }

  function emitProgress() {
    if (!activeMeta || audio.paused || audio.ended) return;
    const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
    chrome.runtime.sendMessage({
      type: 'OFFSCREEN_AUDIO_PROGRESS',
      sessionId: activeMeta.sessionId,
      index: activeMeta.index,
      currentTime: audio.currentTime || 0,
      duration
    }).catch(() => {});
  }

  function startProgressTimer() {
    stopProgressTimer();
    progressTimer = setInterval(emitProgress, 80);
  }

  audio.addEventListener('ended', () => {
    stopProgressTimer();
    const meta = activeMeta;
    activeMeta = null;
    if (meta) {
      chrome.runtime.sendMessage({
        type: 'OFFSCREEN_AUDIO_ENDED',
        sessionId: meta.sessionId,
        index: meta.index
      }).catch(() => {});
    }
  });

  audio.addEventListener('error', () => {
    stopProgressTimer();
    const meta = activeMeta;
    activeMeta = null;
    const errCode = audio.error ? audio.error.code : 'unknown';
    if (meta) {
      chrome.runtime.sendMessage({
        type: 'OFFSCREEN_AUDIO_ERROR',
        sessionId: meta.sessionId,
        index: meta.index,
        error: `音频播放失败 (code=${errCode})`
      }).catch(() => {});
    }
  });

  // 离屏提取 HTML 文章正文（供后台右键「将链接加入稍后收听队列」使用）
  function extractArticleFromHtml(html, url) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(html || '', 'text/html');

    const noiseSelectors = [
      'script', 'style', 'noscript', 'svg', 'iframe', 'nav', 'header',
      'footer', 'aside', 'form', 'button', '.sidebar', '.comments',
      '.comment', '.advertisement', '.ads', '.related', '.share'
    ];
    doc.querySelectorAll(noiseSelectors.join(',')).forEach(el => el.remove());

    let title = '';
    const titleEl = doc.querySelector('#activity-name, article h1, main h1, h1, title');
    if (titleEl) {
      title = (titleEl.textContent || '').replace(/\s+/g, ' ').trim();
    }
    if (!title) title = url || '未命名文章';

    const knownSelectors = [
      '#js_content', '.rich_media_content', '.Post-RichText',
      '.markdown-body', '[itemprop="articleBody"]',
      '.article-content', '.post-content', '.entry-content',
      'article', 'main', '[role="main"]'
    ];

    let root = null;
    for (const sel of knownSelectors) {
      const candidate = doc.querySelector(sel);
      if (candidate && (candidate.textContent || '').trim().length >= 120) {
        root = candidate;
        break;
      }
    }
    if (!root) root = doc.body;

    const blocks = root ? root.querySelectorAll('h1, h2, h3, h4, p, li, blockquote') : [];
    const lines = [];
    if (blocks.length > 0) {
      blocks.forEach(b => {
        if (b.closest('pre')) return;
        const t = (b.textContent || '').replace(/\s+/g, ' ').trim();
        if (t.length >= 2) lines.push(t);
      });
    }

    let text = lines.length > 0
      ? lines.join('\n')
      : ((root && root.textContent) || '').replace(/\s+/g, ' ').trim();

    if (title && text && !text.startsWith(title)) {
      text = `${title}\n${text}`;
    }

    return { title, text };
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.target !== 'offscreen') return false;

    switch (msg.type) {
      case 'OFFSCREEN_PLAY_AUDIO': {
        stopProgressTimer();
        activeMeta = { sessionId: msg.sessionId, index: msg.index };
        audio.pause();
        audio.src = msg.dataUrl;
        audio.preservesPitch = true;
        audio.playbackRate = Math.max(0.5, Math.min(2.5, Number(msg.rate) || 1.0));
        audio.currentTime = 0;

        audio.play()
          .then(() => {
            startProgressTimer();
            sendResponse({ ok: true });
          })
          .catch((err) => {
            activeMeta = null;
            sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
          });
        return true;
      }

      case 'OFFSCREEN_PAUSE_AUDIO': {
        stopProgressTimer();
        audio.pause();
        sendResponse({ ok: true });
        return false;
      }

      case 'OFFSCREEN_RESUME_AUDIO': {
        if (msg.rate) {
          audio.playbackRate = Math.max(0.5, Math.min(2.5, Number(msg.rate) || 1.0));
        }
        audio.play()
          .then(() => {
            startProgressTimer();
            sendResponse({ ok: true });
          })
          .catch((err) => {
            sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
          });
        return true;
      }

      case 'OFFSCREEN_SET_RATE': {
        audio.playbackRate = Math.max(0.5, Math.min(2.5, Number(msg.rate) || 1.0));
        sendResponse({ ok: true });
        return false;
      }

      case 'OFFSCREEN_STOP_AUDIO': {
        stopProgressTimer();
        activeMeta = null;
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
        sendResponse({ ok: true });
        return false;
      }

      case 'OFFSCREEN_PARSE_HTML': {
        try {
          const parsed = extractArticleFromHtml(msg.html, msg.url);
          sendResponse({ ok: true, ...parsed });
        } catch (err) {
          sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
        }
        return false;
      }

      default:
        return false;
    }
  });
})();
