// background.js - V2.0 核心调度器：多标签互斥、AI TTS 预加载队列、跨页播客队列、侧边栏与快捷键

importScripts('lib/settings.js', 'lib/text-engine.js');

const {
  STORAGE_KEYS,
  CONTENT_SCRIPT_FILES,
  MICROSOFT_ZH_VOICE_RE,
  MICROSOFT_EN_VOICE_RE,
  isOffscreenEngine,
  isNeuTtsSettings,
  loadSettings,
  saveSettings
} = self.TTSSettings;
const TextEngine = self.TTSTextEngine;

const MENU_READ_FROM_CURSOR = 'tts_read_from_cursor';

const CONTENT_FILES_JS = CONTENT_SCRIPT_FILES;
const CONTENT_FILES_CSS = ['content.css'];

// 当前全局播放会话（单点真相：同一时刻全浏览器只有一个活跃朗读源）
let sessionSeq = 0;
let activeSession = createIdleSession();

// AI TTS 音频 LRU 缓存与并发去重表
const AI_CACHE_MAX = 18;
const aiAudioCache = new Map();       // cacheKey -> dataUrl
const aiInFlight = new Map();         // cacheKey -> Promise<dataUrl>

// 队列原生 chrome.tts 断点恢复状态
let queueNativeOffset = 0;
let queueNativeSpokenBase = 0;
let queueWatchdogTimer = null;

function createIdleSession() {
  return {
    sessionId: 0,
    mode: 'idle',          // 'idle' | 'tab' | 'queue'
    state: 'idle',         // 'idle' | 'playing' | 'paused'
    tabId: null,
    queueItemId: null,
    title: '',
    url: '',
    engine: 'native',
    rate: 1.0,
    sentences: [],         // [{ text, spokenText, lang }]
    currentIndex: 0,
    remainingSeconds: 0,
    errorMessage: ''
  };
}

// ========== 右键菜单 & 侧边栏初始化 ==========

let menuSetupRunning = false;
let menuSetupPending = false;

function setupContextMenus() {
  if (menuSetupRunning) {
    menuSetupPending = true;
    return;
  }
  menuSetupRunning = true;
  menuSetupPending = false;

  chrome.contextMenus.removeAll(() => {
    void chrome.runtime.lastError;
    // 仅注册唯一一级右键菜单项，不生成二级子菜单，点击即从右键光标处往下朗读
    chrome.contextMenus.create(
      {
        id: MENU_READ_FROM_CURSOR,
        title: '从此处开始往下朗读',
        contexts: ['page', 'selection', 'link']
      },
      () => {
        void chrome.runtime.lastError;
        menuSetupRunning = false;
        if (menuSetupPending) {
          setupContextMenus();
        }
      }
    );
  });
}

chrome.runtime.onInstalled.addListener(setupContextMenus);
chrome.runtime.onStartup.addListener(setupContextMenus);

// ========== Badge 与状态广播 ==========

function updateActionBadge() {
  if (activeSession.state === 'playing') {
    chrome.action.setBadgeText({ text: '▶' }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: '#1a73e8' }).catch(() => {});
  } else if (activeSession.state === 'paused') {
    chrome.action.setBadgeText({ text: '❚❚' }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: '#d97706' }).catch(() => {});
  } else {
    chrome.action.setBadgeText({ text: '' }).catch(() => {});
  }
}

function getSerializableSession() {
  return {
    sessionId: activeSession.sessionId,
    mode: activeSession.mode,
    state: activeSession.state,
    tabId: activeSession.tabId,
    queueItemId: activeSession.queueItemId,
    title: activeSession.title,
    url: activeSession.url,
    engine: activeSession.engine,
    rate: activeSession.rate,
    sentences: activeSession.sentences.map(s => (typeof s === 'string' ? s : s.text)),
    currentIndex: activeSession.currentIndex,
    remainingSeconds: activeSession.remainingSeconds,
    errorMessage: activeSession.errorMessage
  };
}

function broadcastSessionUpdate() {
  updateActionBadge();
  chrome.runtime.sendMessage({
    type: 'SESSION_STATE_CHANGED',
    session: getSerializableSession()
  }).catch(() => {});
}

function broadcastQueueUpdate(queue) {
  chrome.runtime.sendMessage({
    type: 'QUEUE_UPDATED',
    queue
  }).catch(() => {});
}

// ========== Content Script 按需注入 ==========

async function sendToTabWithInject(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (_) {
    await chrome.scripting.insertCSS({
      target: { tabId },
      files: CONTENT_FILES_CSS
    });
    await chrome.scripting.executeScript({
      target: { tabId },
      files: CONTENT_FILES_JS
    });
    return await chrome.tabs.sendMessage(tabId, message);
  }
}

// ========== Offscreen Document 管理 ==========

let offscreenCreating = null;

async function ensureOffscreenDocument() {
  const existing = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT']
  });
  if (existing && existing.length > 0) return;

  if (!offscreenCreating) {
    offscreenCreating = chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['AUDIO_PLAYBACK'],
      justification: '播放 AI TTS 合成音频'
    }).finally(() => {
      offscreenCreating = null;
    });
  }
  await offscreenCreating;
}

async function sendToOffscreen(payload) {
  await ensureOffscreenDocument();
  return await chrome.runtime.sendMessage({ target: 'offscreen', ...payload });
}

// ========== OpenAI 兼容 AI TTS 合成与并行预加载队列 ==========

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, sub);
  }
  return btoa(binary);
}

function resolveSpeechEndpoint(baseUrl) {
  const clean = (baseUrl || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
  if (/\/audio\/speech$/i.test(clean)) return clean;
  return `${clean}/audio/speech`;
}

function makeAiCacheKey(text, settings, lang = 'zh') {
  return [
    resolveSpeechEndpoint(settings.aiBaseUrl),
    settings.aiModel || 'tts-1',
    settings.aiVoice || 'alloy',
    isNeuTtsSettings(settings) ? (lang || 'zh') : '',
    text
  ].join('||');
}

function putAiCache(key, dataUrl) {
  if (aiAudioCache.has(key)) {
    aiAudioCache.delete(key);
  }
  aiAudioCache.set(key, dataUrl);
  while (aiAudioCache.size > AI_CACHE_MAX) {
    const oldest = aiAudioCache.keys().next().value;
    aiAudioCache.delete(oldest);
  }
}

async function synthesizeAiSpeech(text, settings, lang = 'zh') {
  const cleanText = (text || '').trim();
  if (!cleanText) throw new Error('朗读文本为空');

  const key = makeAiCacheKey(cleanText, settings, lang);
  if (aiAudioCache.has(key)) {
    return aiAudioCache.get(key);
  }
  if (aiInFlight.has(key)) {
    return await aiInFlight.get(key);
  }

  const promise = (async () => {
    const endpoint = resolveSpeechEndpoint(settings.aiBaseUrl);
    const headers = { 'Content-Type': 'application/json' };
    if (settings.aiApiKey) {
      headers['Authorization'] = `Bearer ${settings.aiApiKey}`;
    }

    const useNeuTts = isNeuTtsSettings(settings);
    const payload = useNeuTts
      ? {
          model: settings.aiModel || 'neutts-mini-1',
          input: cleanText,
          voice: settings.aiVoice || 'mei',
          language: lang === 'en' ? 'en' : 'zh',
          speed: 1.0,
          response_format: 'wav'
        }
      : {
          model: settings.aiModel || 'tts-1',
          input: cleanText,
          voice: settings.aiVoice || 'alloy',
          response_format: 'mp3'
        };

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 25000);

    let resp;
    try {
      resp = await fetch(endpoint, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify(payload)
      });
    } finally {
      clearTimeout(timeoutId);
    }

    if (!resp.ok) {
      let detail = '';
      try {
        detail = (await resp.text()).slice(0, 180);
      } catch (_) {}
      throw new Error(`AI 语音请求失败 (${resp.status})${detail ? ': ' + detail : ''}`);
    }

    const contentType = resp.headers.get('content-type') || (useNeuTts ? 'audio/wav' : 'audio/mpeg');
    const mime = contentType.split(';')[0].trim() || (useNeuTts ? 'audio/wav' : 'audio/mpeg');
    const buf = await resp.arrayBuffer();
    if (!buf || buf.byteLength < 64) {
      throw new Error('AI 语音返回了空音频');
    }

    const dataUrl = `data:${mime};base64,${arrayBufferToBase64(buf)}`;
    putAiCache(key, dataUrl);
    return dataUrl;
  })();

  aiInFlight.set(key, promise);
  try {
    return await promise;
  } finally {
    aiInFlight.delete(key);
  }
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function resolveAzureVoice(lang, settings) {
  const baseVoice = (settings.azureVoice || 'zh-CN-XiaoxiaoNeural').trim();
  if (settings.autoDetectLanguage && lang === 'en' && !/^en-/i.test(baseVoice)) {
    return (settings.azureEnglishVoice || 'en-US-AvaNeural').trim();
  }
  return baseVoice;
}

function resolveVoiceLocale(voiceId) {
  const m = String(voiceId || '').match(/^([a-z]{2}-[A-Z]{2})-/);
  return m ? m[1] : 'zh-CN';
}

function makeAzureCacheKey(text, voice, region) {
  return ['azure', region || 'eastasia', voice, text].join('||');
}

async function synthesizeAzureSpeech(text, lang, settings) {
  const cleanText = (text || '').trim();
  if (!cleanText) throw new Error('朗读文本为空');

  const apiKey = (settings.azureApiKey || '').trim();
  if (!apiKey) {
    throw new Error('请先在弹窗「微软语音」中填写 Azure Speech Key（官方 F0 免费额度 50万字/月）');
  }

  const region = (settings.azureRegion || 'eastasia').trim().toLowerCase();
  const voice = resolveAzureVoice(lang, settings);
  const key = makeAzureCacheKey(cleanText, voice, region);

  if (aiAudioCache.has(key)) {
    return aiAudioCache.get(key);
  }
  if (aiInFlight.has(key)) {
    return await aiInFlight.get(key);
  }

  const promise = (async () => {
    const endpoint = `https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`;
    const locale = resolveVoiceLocale(voice);
    const ssml = `<speak version='1.0' xml:lang='${locale}'><voice name='${escapeXml(voice)}'>${escapeXml(cleanText)}</voice></speak>`;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 25000);

    let resp;
    try {
      resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Ocp-Apim-Subscription-Key': apiKey,
          'Content-Type': 'application/ssml+xml',
          'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3'
        },
        signal: controller.signal,
        body: ssml
      });
    } finally {
      clearTimeout(timeoutId);
    }

    if (!resp.ok) {
      let detail = '';
      try {
        detail = (await resp.text()).slice(0, 180);
      } catch (_) {}
      throw new Error(`微软语音请求失败 (${resp.status})${detail ? ': ' + detail : ''}`);
    }

    const buf = await resp.arrayBuffer();
    if (!buf || buf.byteLength < 64) {
      throw new Error('微软语音返回了空音频');
    }

    const dataUrl = `data:audio/mpeg;base64,${arrayBufferToBase64(buf)}`;
    putAiCache(key, dataUrl);
    return dataUrl;
  })();

  aiInFlight.set(key, promise);
  try {
    return await promise;
  } finally {
    aiInFlight.delete(key);
  }
}

async function synthesizeCloudSpeech(text, lang, settings) {
  if (settings && settings.engine === 'azure') {
    return await synthesizeAzureSpeech(text, lang, settings);
  }
  return await synthesizeAiSpeech(text, settings, lang);
}

function prefetchAiSentences(sentences, startIndex, settings, count = 2) {
  if (!sentences || sentences.length === 0) return;
  for (let offset = 0; offset < count; offset++) {
    const idx = startIndex + offset;
    if (idx < 0 || idx >= sentences.length) break;
    const item = sentences[idx];
    const spoken = typeof item === 'string' ? item : (item.spokenText || item.text);
    const lang = typeof item === 'string' ? 'zh' : (item.lang || 'zh');
    if (!spoken) continue;
    synthesizeCloudSpeech(spoken, lang, settings).catch(() => {});
  }
}

async function playAiSentence(sessionId, index, spokenText, lang, prefetchList, settings) {
  // 立即并行预加载后续 2 句，消除句间等待
  if (Array.isArray(prefetchList) && prefetchList.length > 0) {
    for (const nextItem of prefetchList) {
      const nextText = typeof nextItem === 'string' ? nextItem : (nextItem && nextItem.spokenText);
      const nextLang = typeof nextItem === 'string' ? lang : ((nextItem && nextItem.lang) || 'zh');
      if (nextText) synthesizeCloudSpeech(nextText, nextLang, settings).catch(() => {});
    }
  } else if (activeSession.sessionId === sessionId) {
    prefetchAiSentences(activeSession.sentences, index + 1, settings, 2);
  }

  const dataUrl = await synthesizeCloudSpeech(spokenText, lang, settings);
  if (activeSession.sessionId !== sessionId || activeSession.state !== 'playing') {
    return { ok: false, stale: true };
  }

  return await sendToOffscreen({
    type: 'OFFSCREEN_PLAY_AUDIO',
    sessionId,
    index,
    dataUrl,
    rate: settings.rate
  });
}

// ========== 全局停止与多标签互斥 ==========

function clearQueueWatchdog() {
  if (queueWatchdogTimer !== null) {
    clearTimeout(queueWatchdogTimer);
    queueWatchdogTimer = null;
  }
}

async function stopActivePlayback({ exceptTabId = null, resetSession = true } = {}) {
  clearQueueWatchdog();
  try {
    chrome.tts.stop();
  } catch (_) {}

  try {
    const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (existing && existing.length > 0) {
      await chrome.runtime.sendMessage({ target: 'offscreen', type: 'OFFSCREEN_STOP_AUDIO' });
    }
  } catch (_) {}

  if (activeSession.mode === 'tab' && activeSession.tabId && activeSession.tabId !== exceptTabId) {
    chrome.tabs.sendMessage(activeSession.tabId, { type: 'STOP_FROM_BG' }).catch(() => {});
  }

  if (resetSession) {
    activeSession = createIdleSession();
    broadcastSessionUpdate();
  }
}

// ========== 播客队列（稍后收听）存储与后台连播 ==========

async function loadQueue() {
  const stored = await chrome.storage.local.get([STORAGE_KEYS.QUEUE]);
  return Array.isArray(stored[STORAGE_KEYS.QUEUE]) ? stored[STORAGE_KEYS.QUEUE] : [];
}

async function saveQueue(queue) {
  await chrome.storage.local.set({ [STORAGE_KEYS.QUEUE]: queue });
  broadcastQueueUpdate(queue);
  return queue;
}

async function addItemToQueue({ title, url, sentences }) {
  const cleanSentences = (sentences || []).filter(Boolean);
  if (cleanSentences.length === 0) {
    throw new Error('未提取到可加入队列的正文文字');
  }

  const queue = await loadQueue();
  const normUrl = TextEngine.normalizePageUrl(url);
  const existingIdx = normUrl ? queue.findIndex(item => TextEngine.normalizePageUrl(item.url) === normUrl) : -1;

  const newItem = {
    id: existingIdx >= 0 ? queue[existingIdx].id : `q_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    title: title || url || '未命名网页',
    url: url || '',
    sentences: cleanSentences,
    currentIndex: existingIdx >= 0 ? Math.min(queue[existingIdx].currentIndex || 0, cleanSentences.length - 1) : 0,
    finished: false,
    addedAt: Date.now()
  };

  if (existingIdx >= 0) {
    queue[existingIdx] = newItem;
  } else {
    queue.push(newItem);
  }

  await saveQueue(queue);
  return newItem;
}

async function addTabToQueue(tab) {
  if (!tab || !tab.id) throw new Error('无效标签页');
  const res = await sendToTabWithInject(tab.id, { type: 'EXTRACT_ARTICLE_FOR_QUEUE' });
  if (!res || !res.ok || !res.sentences || res.sentences.length === 0) {
    throw new Error('当前网页未检测到可朗读的正文');
  }
  return await addItemToQueue({
    title: res.title || tab.title || '未命名网页',
    url: res.url || tab.url || '',
    sentences: res.sentences
  });
}

function pickChromeTtsVoice(voices, lang, preferredName, autoDetect) {
  if (!voices || voices.length === 0) return null;
  if (!autoDetect && preferredName && preferredName !== 'auto') {
    const exact = voices.find(v => v.voiceName === preferredName);
    if (exact) return exact;
  }
  if (autoDetect && lang === 'en') {
    const enVoices = voices.filter(v => (v.lang || '').toLowerCase().startsWith('en'));
    if (enVoices.length > 0) {
      const enPriority = [
        v => /enhanced|premium|neural|natural/i.test(v.voiceName || ''),
        v => MICROSOFT_EN_VOICE_RE.test(v.voiceName || ''),
        v => /samantha|daniel|alex|siri|google us english/i.test(v.voiceName || ''),
        v => /en-US/i.test(v.lang || '')
      ];
      for (const test of enPriority) {
        const hit = enVoices.find(test);
        if (hit) return hit;
      }
      return enVoices[0];
    }
  }
  if (preferredName && preferredName !== 'auto') {
    const exact = voices.find(v => v.voiceName === preferredName);
    if (exact) return exact;
  }
  const zhVoices = voices.filter(v => (v.lang || '').toLowerCase().startsWith('zh'));
  if (zhVoices.length > 0) {
    const zhPriority = [
      v => /enhanced|premium|neural|natural/i.test(v.voiceName || ''),
      v => MICROSOFT_ZH_VOICE_RE.test(v.voiceName || ''),
      v => /siri/i.test(v.voiceName || ''),
      v => /tingting|meijia|sin-ji/i.test(v.voiceName || ''),
      v => /cn|hans/i.test(v.lang || '')
    ];
    for (const test of zhPriority) {
      const hit = zhVoices.find(test);
      if (hit) return hit;
    }
    return zhVoices[0];
  }
  return voices[0];
}

function getChromeTtsVoicesAsync() {
  return new Promise((resolve) => {
    try {
      chrome.tts.getVoices((list) => resolve(list || []));
    } catch (_) {
      resolve([]);
    }
  });
}

async function persistQueueItemProgress(itemId, index, finished = false) {
  const queue = await loadQueue();
  const target = queue.find(q => q.id === itemId);
  if (!target) return;
  target.currentIndex = Math.max(0, Math.min(target.sentences.length - 1, index));
  target.finished = finished;
  await saveQueue(queue);
}

async function playQueueItem(itemId, startIndex = null) {
  const queue = await loadQueue();
  const item = queue.find(q => q.id === itemId);
  if (!item || !item.sentences || item.sentences.length === 0) {
    return { ok: false, error: '队列条目不存在或内容为空' };
  }

  await stopActivePlayback({ resetSession: false });
  const settings = await loadSettings();
  const records = item.sentences.map(raw => {
    const cleaned = TextEngine.sanitizeForSpeech(raw, {
      cleanUrls: settings.cleanUrls,
      cleanCitations: settings.cleanCitations
    });
    const spokenText = cleaned.spokenText || raw;
    return {
      text: raw,
      spokenText,
      lang: TextEngine.detectSentenceLanguage(spokenText),
      totalWeight: TextEngine.buildCharWeights(spokenText).totalWeight
    };
  });

  const idx = startIndex !== null && startIndex !== undefined
    ? Math.max(0, Math.min(records.length - 1, startIndex))
    : Math.max(0, Math.min(records.length - 1, item.finished ? 0 : (item.currentIndex || 0)));

  sessionSeq++;
  activeSession = {
    sessionId: sessionSeq,
    mode: 'queue',
    state: 'playing',
    tabId: null,
    queueItemId: item.id,
    title: item.title,
    url: item.url,
    engine: settings.engine,
    rate: settings.rate,
    sentences: records,
    currentIndex: idx,
    remainingSeconds: TextEngine.estimateRemainingSeconds(records, idx, settings.rate),
    errorMessage: ''
  };
  queueNativeOffset = 0;
  queueNativeSpokenBase = 0;

  broadcastSessionUpdate();
  await speakQueueSentence(activeSession.sessionId, idx, 0);
  return { ok: true };
}

async function advanceQueueToNextItem(finishedItemId) {
  await persistQueueItemProgress(finishedItemId, 0, true);
  const queue = await loadQueue();
  const currentPos = queue.findIndex(q => q.id === finishedItemId);
  const nextItem = queue.slice(currentPos + 1).find(q => !q.finished) || null;
  if (nextItem) {
    await playQueueItem(nextItem.id, 0);
  } else {
    activeSession = createIdleSession();
    broadcastSessionUpdate();
  }
}

async function speakQueueSentence(sessionId, index, charOffset = 0) {
  clearQueueWatchdog();
  if (activeSession.sessionId !== sessionId || activeSession.mode !== 'queue' || activeSession.state !== 'playing') {
    return;
  }

  if (index >= activeSession.sentences.length) {
    const finishedId = activeSession.queueItemId;
    await advanceQueueToNextItem(finishedId);
    return;
  }

  const settings = await loadSettings();
  activeSession.engine = settings.engine;
  activeSession.rate = settings.rate;
  activeSession.currentIndex = index;
  activeSession.remainingSeconds = TextEngine.estimateRemainingSeconds(
    activeSession.sentences,
    index,
    settings.rate
  );
  activeSession.errorMessage = '';
  broadcastSessionUpdate();
  persistQueueItemProgress(activeSession.queueItemId, index, false).catch(() => {});

  const rec = activeSession.sentences[index];

  if (isOffscreenEngine(settings.engine)) {
    try {
      const playRes = await playAiSentence(sessionId, index, rec.spokenText, rec.lang, null, settings);
      if (playRes && playRes.stale) return;
      if (!playRes || !playRes.ok) {
        throw new Error((playRes && playRes.error) || '云端音频播放失败');
      }
      return;
    } catch (err) {
      const errMsg = err && err.message ? err.message : String(err);
      activeSession.errorMessage = errMsg;
      if (!settings.aiFallbackToNative) {
        activeSession.state = 'paused';
        broadcastSessionUpdate();
        return;
      }
      // 自动降级到系统本地语音继续播报
      activeSession.engine = 'native';
      broadcastSessionUpdate();
    }
  }

  // 系统原生 chrome.tts 后台播放
  const sliceText = rec.spokenText.slice(Math.max(0, charOffset));
  if (!sliceText.trim()) {
    speakQueueSentence(sessionId, index + 1, 0);
    return;
  }

  queueNativeSpokenBase = Math.max(0, charOffset);
  queueNativeOffset = queueNativeSpokenBase;

  const voices = await getChromeTtsVoicesAsync();
  const picked = pickChromeTtsVoice(voices, rec.lang, settings.selectedVoice, settings.autoDetectLanguage);

  const ttsOpts = {
    rate: Math.max(0.5, Math.min(2.5, settings.rate || 1.0)),
    lang: picked && picked.lang ? picked.lang : (rec.lang === 'en' ? 'en-US' : 'zh-CN'),
    onEvent(event) {
      if (activeSession.sessionId !== sessionId || activeSession.mode !== 'queue') return;
      if (event.type === 'word' && typeof event.charIndex === 'number') {
        queueNativeOffset = queueNativeSpokenBase + event.charIndex;
      } else if (event.type === 'end') {
        clearQueueWatchdog();
        if (activeSession.state === 'playing' && activeSession.currentIndex === index) {
          queueNativeOffset = 0;
          speakQueueSentence(sessionId, index + 1, 0);
        }
      } else if (event.type === 'error') {
        clearQueueWatchdog();
        if (activeSession.state === 'playing' && activeSession.currentIndex === index) {
          queueNativeOffset = 0;
          speakQueueSentence(sessionId, index + 1, 0);
        }
      }
    }
  };
  if (picked && picked.voiceName) {
    ttsOpts.voiceName = picked.voiceName;
  }

  chrome.tts.stop();
  chrome.tts.speak(sliceText, ttsOpts);

  // 看门狗防静音卡死
  const expectedMs = Math.max(12000, ((rec.totalWeight || 20) * 380) / Math.max(0.5, settings.rate) + 10000);
  queueWatchdogTimer = setTimeout(() => {
    if (activeSession.sessionId === sessionId && activeSession.state === 'playing' && activeSession.currentIndex === index) {
      chrome.tts.stop();
      speakQueueSentence(sessionId, index + 1, 0);
    }
  }, expectedMs);
}

// ========== 右键菜单 & 全局快捷键处理 ==========

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab || !tab.id || info.menuItemId !== MENU_READ_FROM_CURSOR) return;
  try {
    const settings = await loadSettings();
    await sendToTabWithInject(tab.id, { type: 'READ_FROM_LAST_CONTEXT', settings });
  } catch (e) {
    sendToTabWithInject(tab.id, {
      type: 'SHOW_NOTICE',
      message: e && e.message ? e.message : '操作失败'
    }).catch(() => {});
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) return;

  if (command === 'open-side-panel') {
    if (tab.windowId) {
      chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
    }
    return;
  }

  if (command === 'toggle-read-page') {
    if (activeSession.mode === 'tab' && activeSession.tabId === tab.id) {
      if (activeSession.state === 'playing') {
        chrome.tabs.sendMessage(tab.id, { type: 'PAUSE' }).catch(() => {});
      } else if (activeSession.state === 'paused') {
        chrome.tabs.sendMessage(tab.id, { type: 'RESUME' }).catch(() => {});
      }
      return;
    }
    if (activeSession.mode === 'queue') {
      if (activeSession.state === 'playing') {
        await pauseActiveSession();
      } else if (activeSession.state === 'paused') {
        await resumeActiveSession();
      }
      return;
    }
    const settings = await loadSettings();
    sendToTabWithInject(tab.id, { type: 'READ_PAGE', settings }).catch(() => {});
  }
});

// 标签页关闭时清理关联会话
chrome.tabs.onRemoved.addListener((tabId) => {
  if (activeSession.mode === 'tab' && activeSession.tabId === tabId) {
    stopActivePlayback({ exceptTabId: tabId, resetSession: true }).catch(() => {});
  }
});

// ========== 统一播控操作（路由至活跃 Tab 或后台队列） ==========

async function pauseActiveSession() {
  if (activeSession.mode === 'tab' && activeSession.tabId) {
    await chrome.tabs.sendMessage(activeSession.tabId, { type: 'PAUSE' }).catch(() => {});
    return;
  }
  if (activeSession.mode === 'queue' && activeSession.state === 'playing') {
    clearQueueWatchdog();
    activeSession.state = 'paused';
    if (isOffscreenEngine(activeSession.engine)) {
      await sendToOffscreen({ type: 'OFFSCREEN_PAUSE_AUDIO' }).catch(() => {});
    } else {
      chrome.tts.stop();
    }
    broadcastSessionUpdate();
  }
}

async function resumeActiveSession() {
  if (activeSession.mode === 'tab' && activeSession.tabId) {
    await chrome.tabs.sendMessage(activeSession.tabId, { type: 'RESUME' }).catch(() => {});
    return;
  }
  if (activeSession.mode === 'queue' && activeSession.state === 'paused') {
    const settings = await loadSettings();
    activeSession.state = 'playing';
    activeSession.rate = settings.rate;
    broadcastSessionUpdate();
    if (isOffscreenEngine(activeSession.engine) && activeSession.engine === settings.engine) {
      const res = await sendToOffscreen({ type: 'OFFSCREEN_RESUME_AUDIO', rate: settings.rate }).catch(() => null);
      if (!res || !res.ok) {
        await speakQueueSentence(activeSession.sessionId, activeSession.currentIndex, 0);
      }
    } else {
      await speakQueueSentence(activeSession.sessionId, activeSession.currentIndex, queueNativeOffset);
    }
  }
}

async function seekActiveSession(targetIndex) {
  if (activeSession.mode === 'tab' && activeSession.tabId) {
    await chrome.tabs.sendMessage(activeSession.tabId, { type: 'SEEK_TO', index: targetIndex }).catch(() => {});
    return;
  }
  if (activeSession.mode === 'queue') {
    const idx = Math.max(0, Math.min(activeSession.sentences.length - 1, targetIndex));
    queueNativeOffset = 0;
    activeSession.state = 'playing';
    await speakQueueSentence(activeSession.sessionId, idx, 0);
  }
}

async function applySettingsLive(nextSettings) {
  // 通知所有打开的标签页同步配置（含划词气泡、聚光灯、语速/语音实时热更新）
  const tabs = await chrome.tabs.query({});
  for (const t of tabs) {
    if (t.id) {
      chrome.tabs.sendMessage(t.id, { type: 'SETTINGS_UPDATED', settings: nextSettings }).catch(() => {});
    }
  }

  // 如果当前是后台队列在播，实时应用新倍速或引擎
  if (activeSession.mode === 'queue') {
    const engineChanged = activeSession.engine !== nextSettings.engine;
    const rateChanged = Math.abs(activeSession.rate - nextSettings.rate) > 0.01;
    activeSession.rate = nextSettings.rate;
    activeSession.remainingSeconds = TextEngine.estimateRemainingSeconds(
      activeSession.sentences,
      activeSession.currentIndex,
      nextSettings.rate
    );

    if (activeSession.state === 'playing') {
      if (!engineChanged && isOffscreenEngine(activeSession.engine) && rateChanged) {
        await sendToOffscreen({ type: 'OFFSCREEN_SET_RATE', rate: nextSettings.rate }).catch(() => {});
      } else if (engineChanged || rateChanged) {
        const resumeOffset = activeSession.engine === 'native' && !engineChanged ? queueNativeOffset : 0;
        await speakQueueSentence(activeSession.sessionId, activeSession.currentIndex, resumeOffset);
      }
    }
    broadcastSessionUpdate();
  } else if (activeSession.mode === 'tab' && isOffscreenEngine(activeSession.engine)) {
    await sendToOffscreen({ type: 'OFFSCREEN_SET_RATE', rate: nextSettings.rate }).catch(() => {});
  }
}

// ========== 消息路由中心 ==========

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen') return false;

  const handleAsync = async () => {
    switch (msg.type) {
      // ---- 来自 Content Script 的会话生命周期同步 ----
      case 'TAB_SESSION_START': {
        const tabId = sender.tab && sender.tab.id ? sender.tab.id : null;
        await stopActivePlayback({ exceptTabId: tabId, resetSession: false });
        sessionSeq++;
        activeSession = {
          sessionId: sessionSeq,
          mode: 'tab',
          state: 'playing',
          tabId,
          queueItemId: null,
          title: msg.title || (sender.tab && sender.tab.title) || '当前网页',
          url: msg.url || (sender.tab && sender.tab.url) || '',
          engine: msg.engine || 'native',
          rate: msg.rate || 1.0,
          sentences: (msg.sentences || []).map(s => (typeof s === 'string' ? { text: s, spokenText: s } : s)),
          currentIndex: msg.currentIndex || 0,
          remainingSeconds: msg.remainingSeconds || 0,
          errorMessage: ''
        };
        broadcastSessionUpdate();
        return { ok: true, sessionId: activeSession.sessionId };
      }

      case 'TAB_SESSION_UPDATE': {
        const tabId = sender.tab && sender.tab.id ? sender.tab.id : null;
        if (activeSession.mode !== 'tab' || (tabId && activeSession.tabId !== tabId)) {
          return { ok: false };
        }
        if (msg.state) activeSession.state = msg.state;
        if (typeof msg.currentIndex === 'number') activeSession.currentIndex = msg.currentIndex;
        if (typeof msg.remainingSeconds === 'number') activeSession.remainingSeconds = msg.remainingSeconds;
        if (msg.engine) activeSession.engine = msg.engine;
        if (msg.rate) activeSession.rate = msg.rate;
        if (msg.errorMessage !== undefined) activeSession.errorMessage = msg.errorMessage;
        broadcastSessionUpdate();
        return { ok: true };
      }

      case 'TAB_SESSION_STOP': {
        const tabId = sender.tab && sender.tab.id ? sender.tab.id : null;
        if (activeSession.mode === 'tab' && (!tabId || activeSession.tabId === tabId)) {
          await stopActivePlayback({ exceptTabId: tabId, resetSession: true });
        }
        return { ok: true };
      }

      // ---- 来自 Content Script 的云端音频播放/暂停/恢复指令 ----
      case 'BG_PLAY_AI_SENTENCE': {
        const settings = await loadSettings();
        const sid = msg.sessionId || activeSession.sessionId;
        const effectiveSettings = {
          ...settings,
          engine: msg.engine || settings.engine,
          rate: msg.rate || settings.rate
        };
        try {
          const res = await playAiSentence(
            sid,
            msg.index,
            msg.spokenText,
            msg.lang || 'zh',
            msg.prefetchItems || msg.prefetchTexts || [],
            effectiveSettings
          );
          return res;
        } catch (err) {
          return { ok: false, error: err && err.message ? err.message : String(err) };
        }
      }

      case 'BG_OFFSCREEN_PAUSE': {
        const tabId = sender.tab && sender.tab.id ? sender.tab.id : null;
        if (tabId && activeSession.mode === 'tab' && activeSession.tabId && activeSession.tabId !== tabId) {
          return { ok: false, stale: true };
        }
        await sendToOffscreen({ type: 'OFFSCREEN_PAUSE_AUDIO' }).catch(() => {});
        return { ok: true };
      }

      case 'BG_OFFSCREEN_RESUME': {
        const tabId = sender.tab && sender.tab.id ? sender.tab.id : null;
        if (tabId && activeSession.mode === 'tab' && activeSession.tabId && activeSession.tabId !== tabId) {
          return { ok: false, stale: true };
        }
        return await sendToOffscreen({ type: 'OFFSCREEN_RESUME_AUDIO', rate: msg.rate || 1.0 }).catch(err => ({
          ok: false,
          error: err && err.message ? err.message : String(err)
        }));
      }

      case 'BG_OFFSCREEN_STOP': {
        const tabId = sender.tab && sender.tab.id ? sender.tab.id : null;
        if (tabId && activeSession.mode === 'tab' && activeSession.tabId && activeSession.tabId !== tabId) {
          return { ok: false, stale: true };
        }
        const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
        if (existing && existing.length > 0) {
          await chrome.runtime.sendMessage({ target: 'offscreen', type: 'OFFSCREEN_STOP_AUDIO' }).catch(() => {});
        }
        return { ok: true };
      }

      // ---- 来自 Offscreen Document 的音频事件转发 ----
      case 'OFFSCREEN_AUDIO_PROGRESS': {
        if (msg.sessionId !== activeSession.sessionId) return { ok: false };
        if (activeSession.mode === 'tab' && activeSession.tabId) {
          chrome.tabs.sendMessage(activeSession.tabId, {
            type: 'AI_AUDIO_PROGRESS',
            sessionId: msg.sessionId,
            index: msg.index,
            currentTime: msg.currentTime,
            duration: msg.duration
          }).catch(() => {});
        }
        return { ok: true };
      }

      case 'OFFSCREEN_AUDIO_ENDED': {
        if (msg.sessionId !== activeSession.sessionId) return { ok: false };
        if (activeSession.mode === 'tab' && activeSession.tabId) {
          chrome.tabs.sendMessage(activeSession.tabId, {
            type: 'AI_AUDIO_ENDED',
            sessionId: msg.sessionId,
            index: msg.index
          }).catch(() => {});
        } else if (activeSession.mode === 'queue' && activeSession.state === 'playing') {
          await speakQueueSentence(msg.sessionId, msg.index + 1, 0);
        }
        return { ok: true };
      }

      case 'OFFSCREEN_AUDIO_ERROR': {
        if (msg.sessionId !== activeSession.sessionId) return { ok: false };
        if (activeSession.mode === 'tab' && activeSession.tabId) {
          chrome.tabs.sendMessage(activeSession.tabId, {
            type: 'AI_AUDIO_ERROR',
            sessionId: msg.sessionId,
            index: msg.index,
            error: msg.error
          }).catch(() => {});
        } else if (activeSession.mode === 'queue' && activeSession.state === 'playing') {
          await speakQueueSentence(msg.sessionId, msg.index + 1, 0);
        }
        return { ok: true };
      }

      // ---- 统一播控与配置 ----
      case 'BG_GET_SESSION': {
        const settings = await loadSettings();
        return { ok: true, session: getSerializableSession(), settings };
      }

      case 'BG_UPDATE_SETTINGS': {
        const nextSettings = await saveSettings(msg.patch || {});
        await applySettingsLive(nextSettings);
        return { ok: true, settings: nextSettings };
      }

      case 'BG_PAUSE':
        await pauseActiveSession();
        return { ok: true };

      case 'BG_RESUME':
        await resumeActiveSession();
        return { ok: true };

      case 'BG_STOP':
        await stopActivePlayback({ resetSession: true });
        return { ok: true };

      case 'BG_PREV':
        await seekActiveSession(Math.max(0, activeSession.currentIndex - 1));
        return { ok: true };

      case 'BG_NEXT':
        await seekActiveSession(Math.min(Math.max(0, activeSession.sentences.length - 1), activeSession.currentIndex + 1));
        return { ok: true };

      case 'BG_SEEK':
        await seekActiveSession(msg.index || 0);
        return { ok: true };

      case 'BG_TEST_AI_TTS': {
        const settings = await loadSettings();
        const testSettings = { ...settings, ...(msg.override || {}) };
        const startedAt = Date.now();
        try {
          const sampleText = testSettings.engine === 'azure'
            ? (/^en-/i.test(testSettings.azureVoice || '')
              ? 'Hello, this is a Microsoft Neural voice test.'
              : '你好，这是微软神经网络语音试听测试。')
            : '你好，这是网页朗读助手的 AI 语音连通测试。';
          const sampleLang = /^en-/i.test(testSettings.azureVoice || '') ? 'en' : 'zh';
          const dataUrl = await synthesizeCloudSpeech(sampleText, sampleLang, testSettings);
          const playRes = await sendToOffscreen({
            type: 'OFFSCREEN_PLAY_AUDIO',
            sessionId: -1,
            index: 0,
            dataUrl,
            rate: testSettings.rate || 1.0
          });
          return {
            ok: Boolean(playRes && playRes.ok),
            latencyMs: Date.now() - startedAt,
            error: playRes && playRes.error ? playRes.error : ''
          };
        } catch (err) {
          return {
            ok: false,
            latencyMs: Date.now() - startedAt,
            error: err && err.message ? err.message : String(err)
          };
        }
      }

      case 'BG_OPEN_SIDE_PANEL': {
        const windowId = (sender.tab && sender.tab.windowId) || msg.windowId;
        if (windowId) {
          await chrome.sidePanel.open({ windowId });
          return { ok: true };
        }
        const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (activeTab && activeTab.windowId) {
          await chrome.sidePanel.open({ windowId: activeTab.windowId });
          return { ok: true };
        }
        return { ok: false };
      }

      case 'BG_FOCUS_ACTIVE_TAB': {
        if (activeSession.mode === 'tab' && activeSession.tabId) {
          const t = await chrome.tabs.get(activeSession.tabId).catch(() => null);
          if (t) {
            await chrome.tabs.update(t.id, { active: true });
            await chrome.windows.update(t.windowId, { focused: true });
            return { ok: true };
          }
        } else if (activeSession.url) {
          await chrome.tabs.create({ url: activeSession.url });
          return { ok: true };
        }
        return { ok: false };
      }

      // ---- 播客队列 CRUD ----
      case 'QUEUE_GET': {
        const queue = await loadQueue();
        return { ok: true, queue, session: getSerializableSession() };
      }

      case 'QUEUE_ADD_CURRENT_TAB': {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        const item = await addTabToQueue(tab);
        const queue = await loadQueue();
        return { ok: true, item, queue };
      }

      case 'QUEUE_PLAY_ITEM': {
        return await playQueueItem(msg.itemId, msg.sentenceIndex);
      }

      case 'QUEUE_REMOVE_ITEM': {
        const queue = await loadQueue();
        const next = queue.filter(q => q.id !== msg.itemId);
        if (activeSession.mode === 'queue' && activeSession.queueItemId === msg.itemId) {
          await stopActivePlayback({ resetSession: true });
        }
        await saveQueue(next);
        return { ok: true, queue: next };
      }

      case 'QUEUE_MOVE_ITEM': {
        const queue = await loadQueue();
        const idx = queue.findIndex(q => q.id === msg.itemId);
        const target = idx + (msg.direction || 0);
        if (idx >= 0 && target >= 0 && target < queue.length) {
          const [moved] = queue.splice(idx, 1);
          queue.splice(target, 0, moved);
          await saveQueue(queue);
        }
        return { ok: true, queue };
      }

      case 'QUEUE_CLEAR_FINISHED': {
        const queue = await loadQueue();
        const next = queue.filter(q => !q.finished);
        await saveQueue(next);
        return { ok: true, queue: next };
      }

      default:
        return { ok: false };
    }
  };

  handleAsync()
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: err && err.message ? err.message : String(err) }));

  return true;
});
