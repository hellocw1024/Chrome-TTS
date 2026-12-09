// lib/settings.js - V2.0 统一配置 Schema 与存储辅助（兼容 Content / SW / Popup / SidePanel / Node）

(function (root) {
  'use strict';

  const STORAGE_KEYS = {
    SETTINGS: 'tts_settings_v2',
    QUEUE: 'tts_playlist_queue_v2',
    BOOKMARKS: 'tts_bookmarks_v2'
  };

  const DEFAULT_SETTINGS = {
    rate: 1.0,
    engine: 'native',              // 'native' | 'openai'
    selectedVoice: 'auto',         // 系统语音名称或 'auto'
    autoDetectLanguage: true,      // 自动中英切音
    // OpenAI 兼容 TTS API 配置（支持 OpenAI / SiliconFlow / 本地 Kokoro-FastAPI / Edge-TTS 网关）
    aiBaseUrl: 'https://api.openai.com/v1',
    aiApiKey: '',
    aiModel: 'tts-1',
    aiVoice: 'alloy',
    aiFallbackToNative: true,      // AI 语音失败时自动降级到系统语音
    // 听觉清洗
    codeBlockMode: 'announce',     // 'announce' | 'skip' | 'read'
    cleanUrls: true,               // 过滤/简化长 URL
    cleanCitations: true,          // 过滤文献角标 [1][2]
    // 页面交互与视觉
    selectionBubble: true,         // 划词迷你朗读气泡（默认开启）
    spotlightMode: false,          // 专注聚光灯模式（默认关闭）
    autoResumePrompt: true         // 长文断点续听轻提示
  };

  const MIN_RATE = 0.5;
  const MAX_RATE = 2.5;
  const RATE_PRESETS = [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0, 2.25, 2.5];

  function normalizeSettings(raw, legacy = {}) {
    const merged = { ...DEFAULT_SETTINGS };

    // 兼容 V1.x 旧存储键（rate, selectedVoice）
    if (legacy && legacy.rate !== undefined && legacy.rate !== null) {
      const parsedRate = parseFloat(legacy.rate);
      if (Number.isFinite(parsedRate)) {
        merged.rate = clampRate(parsedRate);
      }
    }
    if (legacy && typeof legacy.selectedVoice === 'string' && legacy.selectedVoice) {
      merged.selectedVoice = legacy.selectedVoice;
    }

    if (raw && typeof raw === 'object') {
      for (const key of Object.keys(DEFAULT_SETTINGS)) {
        if (raw[key] !== undefined && raw[key] !== null) {
          merged[key] = raw[key];
        }
      }
    }

    merged.rate = clampRate(parseFloat(merged.rate));
    merged.engine = merged.engine === 'openai' ? 'openai' : 'native';
    merged.codeBlockMode = ['announce', 'skip', 'read'].includes(merged.codeBlockMode)
      ? merged.codeBlockMode
      : 'announce';
    merged.aiBaseUrl = String(merged.aiBaseUrl || DEFAULT_SETTINGS.aiBaseUrl).trim().replace(/\/+$/, '');
    merged.aiApiKey = String(merged.aiApiKey || '').trim();
    merged.aiModel = String(merged.aiModel || DEFAULT_SETTINGS.aiModel).trim();
    merged.aiVoice = String(merged.aiVoice || DEFAULT_SETTINGS.aiVoice).trim();
    merged.autoDetectLanguage = Boolean(merged.autoDetectLanguage);
    merged.aiFallbackToNative = Boolean(merged.aiFallbackToNative);
    merged.cleanUrls = Boolean(merged.cleanUrls);
    merged.cleanCitations = Boolean(merged.cleanCitations);
    merged.selectionBubble = Boolean(merged.selectionBubble);
    merged.spotlightMode = Boolean(merged.spotlightMode);
    merged.autoResumePrompt = Boolean(merged.autoResumePrompt);

    return merged;
  }

  function clampRate(val) {
    if (!Number.isFinite(val)) return 1.0;
    return Math.round(Math.max(MIN_RATE, Math.min(MAX_RATE, val)) * 100) / 100;
  }

  function formatRate(val) {
    const r = clampRate(parseFloat(val));
    return `${r.toFixed(2).replace(/0$/, '')}x`;
  }

  function stepRate(currentRate, direction) {
    const r = clampRate(parseFloat(currentRate));
    if (direction > 0) {
      for (const preset of RATE_PRESETS) {
        if (preset > r + 0.02) return preset;
      }
      return MAX_RATE;
    }
    if (direction < 0) {
      for (let i = RATE_PRESETS.length - 1; i >= 0; i--) {
        if (RATE_PRESETS[i] < r - 0.02) return RATE_PRESETS[i];
      }
      return MIN_RATE;
    }
    return r;
  }

  function nextPresetRate(currentRate) {
    const r = clampRate(currentRate);
    for (const preset of RATE_PRESETS) {
      if (preset > r + 0.02) return preset;
    }
    return RATE_PRESETS[0];
  }

  async function loadSettings() {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
      return { ...DEFAULT_SETTINGS };
    }
    const stored = await chrome.storage.local.get([
      STORAGE_KEYS.SETTINGS,
      'rate',
      'selectedVoice'
    ]);
    return normalizeSettings(stored[STORAGE_KEYS.SETTINGS], {
      rate: stored.rate,
      selectedVoice: stored.selectedVoice
    });
  }

  async function saveSettings(patch) {
    const current = await loadSettings();
    const next = normalizeSettings({ ...current, ...patch });
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      await chrome.storage.local.set({
        [STORAGE_KEYS.SETTINGS]: next,
        rate: String(next.rate),
        selectedVoice: next.selectedVoice
      });
    }
    return next;
  }

  const api = {
    STORAGE_KEYS,
    DEFAULT_SETTINGS,
    MIN_RATE,
    MAX_RATE,
    RATE_PRESETS,
    clampRate,
    formatRate,
    stepRate,
    nextPresetRate,
    normalizeSettings,
    loadSettings,
    saveSettings
  };

  root.TTSSettings = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
