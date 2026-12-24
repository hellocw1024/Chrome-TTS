/**
 * [INPUT]: 依赖浏览器 HTMLAudioElement 与 chrome.runtime.onMessage
 * [OUTPUT]: 接收 target='offscreen' 音频控制指令并上报播放进度/结束/错误事件
 * [POS]: 离屏音频播放执行层，服务于 background.js 的 AI TTS 播放与后台队列
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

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

      default:
        return false;
    }
  });
})();
