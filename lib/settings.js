// lib/settings.js - V2.0 统一配置 Schema 与存储辅助（兼容 Content / SW / Popup / SidePanel / Node）

(function (root) {
  'use strict';

  const STORAGE_KEYS = {
    SETTINGS: 'tts_settings_v2',
    QUEUE: 'tts_playlist_queue_v2',
    BOOKMARKS: 'tts_bookmarks_v2'
  };

  // 与 manifest.json content_scripts[0].js 保持严格同构的单一真相源
  const CONTENT_SCRIPT_FILES = [
    'lib/settings.js',
    'lib/text-engine.js',
    'content/dom-utils.js',
    'content/extractor.js',
    'adapters/registry.js',
    'adapters/x.js',
    'content/overlay.js',
    'content/ui.js',
    'content.js'
  ];

  const MICROSOFT_VOICES = [
    // 普通话女声
    { id: 'zh-CN-XiaoxiaoNeural', label: '晓晓（女 · 温暖自然，推荐）', group: '普通话女声', lang: 'zh-CN' },
    { id: 'zh-CN-XiaoyiNeural', label: '晓伊（女 · 活泼清新）', group: '普通话女声', lang: 'zh-CN' },
    // 普通话男声
    { id: 'zh-CN-YunxiNeural', label: '云希（男 · 阳光青年）', group: '普通话男声', lang: 'zh-CN' },
    { id: 'zh-CN-YunjianNeural', label: '云健（男 · 沉稳播音）', group: '普通话男声', lang: 'zh-CN' },
    { id: 'zh-CN-YunyangNeural', label: '云扬（男 · 新闻专业）', group: '普通话男声', lang: 'zh-CN' },
    { id: 'zh-CN-YunxiaNeural', label: '云夏（男 · 少年活力）', group: '普通话男声', lang: 'zh-CN' },
    // 方言与粤语/台湾
    { id: 'zh-CN-liaoning-XiaobeiNeural', label: '晓北（女 · 东北方言）', group: '方言与粤台', lang: 'zh-CN' },
    { id: 'zh-CN-shaanxi-XiaoniNeural', label: '晓妮（女 · 陕西方言）', group: '方言与粤台', lang: 'zh-CN' },
    { id: 'zh-HK-HiuMaanNeural', label: '晓曼（女 · 粤语）', group: '方言与粤台', lang: 'zh-HK' },
    { id: 'zh-HK-WanLungNeural', label: '云龙（男 · 粤语）', group: '方言与粤台', lang: 'zh-HK' },
    { id: 'zh-TW-HsiaoChenNeural', label: '晓臻（女 · 台湾国语）', group: '方言与粤台', lang: 'zh-TW' },
    { id: 'zh-TW-YunJheNeural', label: '云哲（男 · 台湾国语）', group: '方言与粤台', lang: 'zh-TW' },
    // 英语神经网络语音
    { id: 'en-US-AvaNeural', label: 'Ava（女 · 美式自然）', group: '英语语音', lang: 'en-US' },
    { id: 'en-US-AndrewNeural', label: 'Andrew（男 · 美式自然）', group: '英语语音', lang: 'en-US' },
    { id: 'en-US-JennyNeural', label: 'Jenny（女 · 美式亲和）', group: '英语语音', lang: 'en-US' },
    { id: 'en-US-GuyNeural', label: 'Guy（男 · 美式新闻）', group: '英语语音', lang: 'en-US' },
    { id: 'en-GB-SoniaNeural', label: 'Sonia（女 · 英式自然）', group: '英语语音', lang: 'en-GB' }
  ];

  const AZURE_REGIONS = [
    { id: 'eastasia', label: '东亚 / 香港 (eastasia)' },
    { id: 'southeastasia', label: '东南亚 / 新加坡 (southeastasia)' },
    { id: 'japaneast', label: '日本东部 (japaneast)' },
    { id: 'koreacentral', label: '韩国中部 (koreacentral)' },
    { id: 'eastus', label: '美国东部 (eastus)' },
    { id: 'westus', label: '美国西部 (westus)' },
    { id: 'westeurope', label: '西欧 (westeurope)' }
  ];

  const MICROSOFT_ZH_VOICE_RE = /xiaoxiao|yunxi|yunjian|xiaoyi|yunyang|yunxia|xiaobei|xiaoni|hiumaan|wanlung|hsiaochen|yunjhe/i;
  const MICROSOFT_EN_VOICE_RE = /ava|andrew|jenny|aria|guy|sonia|brian|emma/i;

  const AI_TTS_PRESETS = {
    neutts: {
      id: 'neutts',
      label: '本地 NeuTTS Mini 1',
      aiBaseUrl: 'http://127.0.0.1:8766/v1/audio/speech',
      aiApiKey: '',
      aiModel: 'neutts-mini-1',
      aiVoice: 'mei'
    },
    openai: {
      id: 'openai',
      label: 'OpenAI TTS',
      aiBaseUrl: 'https://api.openai.com/v1',
      aiModel: 'tts-1',
      aiVoice: 'alloy'
    }
  };

  const NEUTTS_VOICES = [
    { id: 'mei', label: 'mei（女 · 默认）' },
    { id: 'wei', label: 'wei（男）' },
    { id: 'hao', label: 'hao（男）' }
  ];

  const DEFAULT_SETTINGS = {
    rate: 1.0,
    engine: 'native',              // 'native' | 'azure' | 'openai'
    selectedVoice: 'auto',         // 系统语音名称或 'auto'
    autoDetectLanguage: true,      // 自动中英切音
    // 微软官方 Azure Speech（F0 免费额度 50万字/月）
    azureRegion: 'eastasia',
    azureApiKey: '',
    azureVoice: 'zh-CN-XiaoxiaoNeural',
    azureEnglishVoice: 'en-US-AvaNeural',
    // 本地 NeuTTS / OpenAI 兼容 TTS API 配置（默认指向本地 NeuTTS Mini 1）
    aiBaseUrl: AI_TTS_PRESETS.neutts.aiBaseUrl,
    aiApiKey: '',
    aiModel: AI_TTS_PRESETS.neutts.aiModel,
    aiVoice: AI_TTS_PRESETS.neutts.aiVoice,
    aiFallbackToNative: true,      // 云端/本地 AI 语音失败时自动降级到系统语音
    // 听觉清洗
    codeBlockMode: 'announce',     // 'announce' | 'skip' | 'read'
    cleanUrls: true,               // 过滤/简化长 URL
    cleanCitations: true,          // 过滤文献角标 [1][2]
    // 页面交互与视觉
    selectionBubble: true,         // 划词迷你朗读气泡（默认开启）
    spotlightMode: false,          // 专注聚光灯模式（默认关闭）
    autoResumePrompt: true         // 长文断点续听轻提示
  };

  function isNeuTtsSettings(settings) {
    if (!settings) return false;
    const url = String(settings.aiBaseUrl || '');
    const model = String(settings.aiModel || '');
    return /^neutts/i.test(model) || /127\.0\.0\.1:8766|localhost:8766/i.test(url);
  }

  function detectAiPreset(settings) {
    if (isNeuTtsSettings(settings)) return 'neutts';
    const url = String((settings && settings.aiBaseUrl) || '');
    if (/api\.openai\.com/i.test(url)) return 'openai';
    return '';
  }

  function isOffscreenEngine(engine) {
    return engine === 'openai' || engine === 'azure';
  }

  function getEngineLabel(engine) {
    if (engine === 'azure') return '微软语音';
    if (engine === 'openai') return 'AI 语音';
    return '系统语音';
  }

  function getEngineShortLabel(engine) {
    if (engine === 'azure') return '微软';
    if (engine === 'openai') return 'AI';
    return '系统';
  }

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
    merged.engine = ['native', 'azure', 'openai'].includes(merged.engine) ? merged.engine : 'native';
    merged.azureRegion = String(merged.azureRegion || DEFAULT_SETTINGS.azureRegion).trim().toLowerCase().replace(/[^a-z0-9-]/g, '') || 'eastasia';
    merged.azureApiKey = String(merged.azureApiKey || '').trim();
    merged.azureVoice = String(merged.azureVoice || DEFAULT_SETTINGS.azureVoice).trim();
    merged.azureEnglishVoice = String(merged.azureEnglishVoice || DEFAULT_SETTINGS.azureEnglishVoice).trim();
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
    CONTENT_SCRIPT_FILES,
    MICROSOFT_VOICES,
    AZURE_REGIONS,
    MICROSOFT_ZH_VOICE_RE,
    MICROSOFT_EN_VOICE_RE,
    AI_TTS_PRESETS,
    NEUTTS_VOICES,
    DEFAULT_SETTINGS,
    MIN_RATE,
    MAX_RATE,
    RATE_PRESETS,
    isOffscreenEngine,
    isNeuTtsSettings,
    detectAiPreset,
    getEngineLabel,
    getEngineShortLabel,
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
