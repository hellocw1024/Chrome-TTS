// popup.js - V2.0 快捷弹窗：实时热更新、AI TTS 配置与测试、清洗/交互开关、队列与侧边栏入口

(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const Settings = window.TTSSettings;
  const TextEngine = window.TTSTextEngine;

  let currentSettings = { ...Settings.DEFAULT_SETTINGS };
  let voices = [];
  let aiInputDebounce = null;

  document.addEventListener('DOMContentLoaded', async () => {
    currentSettings = await Settings.loadSettings();
    populateMicrosoftCatalogs();
    renderSettingsToForm(currentSettings);
    loadVoices();
    bindEvents();
    await loadSelectedText();
    await syncSessionState();
  });

  function populateMicrosoftCatalogs() {
    const azureVoiceSelect = $('azureVoiceSelect');
    if (azureVoiceSelect && Array.isArray(Settings.MICROSOFT_VOICES)) {
      azureVoiceSelect.innerHTML = '';
      const groups = new Map();
      Settings.MICROSOFT_VOICES.forEach(v => {
        if (!groups.has(v.group)) groups.set(v.group, []);
        groups.get(v.group).push(v);
      });
      groups.forEach((list, groupName) => {
        const og = document.createElement('optgroup');
        og.label = groupName;
        list.forEach(v => {
          const opt = document.createElement('option');
          opt.value = v.id;
          opt.textContent = v.label;
          og.appendChild(opt);
        });
        azureVoiceSelect.appendChild(og);
      });
    }

    const regionSelect = $('azureRegionSelect');
    if (regionSelect && Array.isArray(Settings.AZURE_REGIONS)) {
      regionSelect.innerHTML = '';
      Settings.AZURE_REGIONS.forEach(r => {
        const opt = document.createElement('option');
        opt.value = r.id;
        opt.textContent = r.label;
        regionSelect.appendChild(opt);
      });
    }

    const neuSelect = $('neuTtsVoiceSelect');
    if (neuSelect && Array.isArray(Settings.NEUTTS_VOICES)) {
      neuSelect.innerHTML = '';
      Settings.NEUTTS_VOICES.forEach(v => {
        const opt = document.createElement('option');
        opt.value = v.id;
        opt.textContent = v.label;
        neuSelect.appendChild(opt);
      });
    }

    const datalist = $('aiVoicePresets');
    if (datalist) {
      datalist.innerHTML = '';
      (Settings.NEUTTS_VOICES || []).forEach(v => {
        const opt = document.createElement('option');
        opt.value = v.id;
        opt.label = `NeuTTS · ${v.label}`;
        datalist.appendChild(opt);
      });
      const baseVoices = ['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'];
      baseVoices.forEach(id => {
        const opt = document.createElement('option');
        opt.value = id;
        opt.label = `OpenAI · ${id}`;
        datalist.appendChild(opt);
      });
      (Settings.MICROSOFT_VOICES || []).forEach(v => {
        const opt = document.createElement('option');
        opt.value = v.id;
        opt.label = `微软 · ${v.label}`;
        datalist.appendChild(opt);
      });
    }
  }

  async function getActiveTab() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab;
  }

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

  async function sendMessageWithInject(tabId, message) {
    try {
      return await chrome.tabs.sendMessage(tabId, message);
    } catch (_) {
      await chrome.scripting.insertCSS({
        target: { tabId },
        files: ['content.css']
      });
      await chrome.scripting.executeScript({
        target: { tabId },
        files: Settings.CONTENT_SCRIPT_FILES
      });
      return await chrome.tabs.sendMessage(tabId, message);
    }
  }

  async function updateSettingsLive(patch) {
    const res = await sendBg({ type: 'BG_UPDATE_SETTINGS', patch });
    if (res && res.settings) {
      currentSettings = res.settings;
    } else {
      currentSettings = await Settings.saveSettings(patch);
    }
    return currentSettings;
  }

  function renderSettingsToForm(s) {
    $('rateSlider').value = String(s.rate);
    $('rateValue').textContent = `${Number(s.rate).toFixed(1)}x`;

    document.querySelectorAll('#engineSwitch .seg-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.engine === s.engine);
    });
    $('nativeVoiceBox').hidden = s.engine !== 'native';
    $('azureVoiceBox').hidden = s.engine !== 'azure';
    $('aiVoiceBox').hidden = s.engine !== 'openai';

    $('autoDetectLangCheck').checked = Boolean(s.autoDetectLanguage);
    if ($('azureAutoDetectCheck')) $('azureAutoDetectCheck').checked = Boolean(s.autoDetectLanguage);
    if ($('azureVoiceSelect')) $('azureVoiceSelect').value = s.azureVoice || 'zh-CN-XiaoxiaoNeural';
    if ($('azureRegionSelect')) $('azureRegionSelect').value = s.azureRegion || 'eastasia';
    if ($('azureApiKeyInput')) $('azureApiKeyInput').value = s.azureApiKey || '';
    if ($('azureFallbackCheck')) $('azureFallbackCheck').checked = Boolean(s.aiFallbackToNative);

    $('aiBaseUrlInput').value = s.aiBaseUrl || '';
    $('aiApiKeyInput').value = s.aiApiKey || '';
    $('aiModelInput').value = s.aiModel || 'neutts-mini-1';
    $('aiVoiceInput').value = s.aiVoice || 'mei';
    $('aiFallbackCheck').checked = Boolean(s.aiFallbackToNative);
    updateAiPresetPills(s);

    $('codeBlockSelect').value = s.codeBlockMode || 'announce';
    $('cleanUrlsCheck').checked = Boolean(s.cleanUrls);
    $('cleanCitationsCheck').checked = Boolean(s.cleanCitations);
    $('selectionBubbleCheck').checked = Boolean(s.selectionBubble);
    $('spotlightCheck').checked = Boolean(s.spotlightMode);
    $('autoResumeCheck').checked = Boolean(s.autoResumePrompt);

    if ($('voiceSelect').options.length > 1) {
      $('voiceSelect').value = s.selectedVoice || 'auto';
    }
  }

  function loadVoices() {
    voices = speechSynthesis.getVoices();
    populateVoiceSelect(voices);

    speechSynthesis.onvoiceschanged = () => {
      voices = speechSynthesis.getVoices();
      populateVoiceSelect(voices);
    };
  }

  function populateVoiceSelect(voiceList) {
    const select = $('voiceSelect');
    select.innerHTML = '<option value="auto">自动选择最佳中文语音</option>';

    const isMsVoice = (v) => /microsoft/i.test(v.name || '') ||
      (Settings.MICROSOFT_ZH_VOICE_RE && Settings.MICROSOFT_ZH_VOICE_RE.test(v.name || ''));
    const msVoices = voiceList.filter(v => isMsVoice(v));
    const msSet = new Set(msVoices);
    const zhVoices = voiceList.filter(v => !msSet.has(v) && (v.lang || '').toLowerCase().startsWith('zh'));
    const enVoices = voiceList.filter(v => !msSet.has(v) && (v.lang || '').toLowerCase().startsWith('en'));
    const otherVoices = voiceList.filter(v => {
      if (msSet.has(v)) return false;
      const l = (v.lang || '').toLowerCase();
      return !l.startsWith('zh') && !l.startsWith('en');
    });

    const appendGroup = (label, list) => {
      if (list.length === 0) return;
      const group = document.createElement('optgroup');
      group.label = label;
      list.forEach(v => {
        const opt = document.createElement('option');
        opt.value = v.name;
        opt.textContent = `${v.name} (${v.lang})`;
        group.appendChild(opt);
      });
      select.appendChild(group);
    };

    appendGroup('微软免费语音（系统内置）', msVoices);
    zhVoices.forEach(v => {
      const opt = document.createElement('option');
      opt.value = v.name;
      opt.textContent = `${v.name} (${v.lang})`;
      select.appendChild(opt);
    });
    appendGroup('英语语音', enVoices);
    appendGroup('其他语言', otherVoices);

    if (currentSettings.selectedVoice) {
      select.value = currentSettings.selectedVoice;
    }
  }

  function isXUrl(url) {
    if (!url) return false;
    try {
      const host = new URL(url).hostname;
      return /(^|\.)(x\.com|twitter\.com)$/i.test(host);
    } catch (_) {
      return false;
    }
  }

  async function loadSelectedText() {
    try {
      const tab = await getActiveTab();
      if (!tab || !tab.id) return;
      if ($('xActionsRow')) {
        $('xActionsRow').hidden = !isXUrl(tab.url);
      }
      const response = await sendMessageWithInject(tab.id, { type: 'GET_SELECTED_TEXT' });
      if (response && response.text) {
        $('previewContent').textContent = response.text.slice(0, 180) + (response.text.length > 180 ? '...' : '');
        $('playSelectedBtn').disabled = false;
      } else {
        $('previewContent').textContent = '点「朗读正文」从头读，点「从光标处朗读」点选起点，或直接划词点击气泡开读。';
        $('playSelectedBtn').disabled = true;
      }
    } catch (_) {
      $('previewContent').textContent = '当前页面不支持朗读（如浏览器内置设置页），但你仍可打开侧边栏收听队列。';
      $('playSelectedBtn').disabled = true;
      $('readPageBtn').disabled = true;
      $('readFromCursorBtn').disabled = true;
      $('addQueueBtn').disabled = true;
    }
  }

  function applySessionUi(session) {
    const dot = $('statusDot');
    const text = $('statusText');
    const meta = $('statusMeta');
    const prevBtn = $('prevBtn');
    const pauseBtn = $('pauseBtn');
    const resumeBtn = $('resumeBtn');
    const nextBtn = $('nextBtn');
    const stopBtn = $('stopBtn');

    dot.className = 'dot';
    const active = session && session.state !== 'idle';

    prevBtn.disabled = !active;
    nextBtn.disabled = !active;
    stopBtn.disabled = !active;
    pauseBtn.disabled = !(session && session.state === 'playing');
    resumeBtn.disabled = !(session && session.state === 'paused');

    if (!active) {
      text.textContent = '就绪';
      meta.textContent = Settings.getEngineLabel(currentSettings.engine);
      return;
    }

    const total = session.sentences ? session.sentences.length : 0;
    const idx = Math.min(total, (session.currentIndex || 0) + 1);
    const rem = TextEngine ? TextEngine.formatDuration(session.remainingSeconds || 0) : '';
    const engLabel = Settings.getEngineShortLabel(session.engine);

    if (session.state === 'playing') {
      dot.classList.add('playing');
      text.textContent = session.mode === 'queue' ? '队列播放中' : '朗读中';
    } else if (session.state === 'paused') {
      dot.classList.add('paused');
      text.textContent = '已暂停';
    }
    meta.textContent = `${idx}/${total}${rem ? ' · 剩 ' + rem : ''} · ${engLabel}`;
  }

  async function syncSessionState() {
    const res = await sendBg({ type: 'BG_GET_SESSION' });
    if (res && res.session) {
      applySessionUi(res.session);
    }
  }

  function updateAiPresetPills(s) {
    const activePreset = Settings.detectAiPreset ? Settings.detectAiPreset(s) : '';
    document.querySelectorAll('#aiPresetRow .preset-pill').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.preset === activePreset);
    });
    const isNeu = Settings.isNeuTtsSettings ? Settings.isNeuTtsSettings(s) : false;
    const neuSelect = $('neuTtsVoiceSelect');
    const voiceInput = $('aiVoiceInput');
    if (neuSelect && voiceInput) {
      neuSelect.hidden = !isNeu;
      voiceInput.hidden = isNeu;
      if (isNeu) {
        const validIds = (Settings.NEUTTS_VOICES || []).map(v => v.id);
        const curVoice = (s && s.aiVoice) || voiceInput.value || 'mei';
        neuSelect.value = validIds.includes(curVoice) ? curVoice : 'mei';
      }
    }
  }

  function scheduleAiFieldSave() {
    updateAiPresetPills({
      aiBaseUrl: $('aiBaseUrlInput').value,
      aiModel: $('aiModelInput').value
    });
    if (aiInputDebounce) clearTimeout(aiInputDebounce);
    aiInputDebounce = setTimeout(() => {
      updateSettingsLive({
        aiBaseUrl: $('aiBaseUrlInput').value,
        aiApiKey: $('aiApiKeyInput').value,
        aiModel: $('aiModelInput').value,
        aiVoice: $('aiVoiceInput').value
      });
    }, 300);
  }

  function bindEvents() {
    $('openSidePanelBtn').addEventListener('click', async () => {
      const tab = await getActiveTab();
      await sendBg({ type: 'BG_OPEN_SIDE_PANEL', windowId: tab && tab.windowId });
      window.close();
    });

    $('readPageBtn').addEventListener('click', async () => {
      const tab = await getActiveTab();
      if (!tab || !tab.id) return;
      const res = await sendMessageWithInject(tab.id, {
        type: 'READ_PAGE',
        settings: currentSettings
      });
      if (res && res.ok) {
        await syncSessionState();
      }
    });

    $('readFromCursorBtn').addEventListener('click', async () => {
      const tab = await getActiveTab();
      if (!tab || !tab.id) return;
      await sendMessageWithInject(tab.id, {
        type: 'START_PICK_MODE',
        settings: currentSettings
      });
      window.close();
    });

    $('playSelectedBtn').addEventListener('click', async () => {
      const tab = await getActiveTab();
      if (!tab || !tab.id) return;
      const res = await sendMessageWithInject(tab.id, {
        type: 'PLAY_SELECTED',
        settings: currentSettings
      });
      if (res && res.ok) {
        await syncSessionState();
      }
    });

    $('addQueueBtn').addEventListener('click', async () => {
      $('addQueueBtn').disabled = true;
      const res = await sendBg({ type: 'QUEUE_ADD_CURRENT_TAB' });
      $('addQueueBtn').disabled = false;
      if (res && res.ok) {
        $('previewContent').textContent = `✅ 已加入稍后收听队列：${res.item.title}`;
      } else {
        $('previewContent').textContent = `⚠️ ${(res && res.error) || '加入队列失败'}`;
      }
    });

    if ($('copyXPostBtn')) {
      $('copyXPostBtn').addEventListener('click', async () => {
        const tab = await getActiveTab();
        if (!tab || !tab.id) return;
        $('copyXPostBtn').disabled = true;
        const res = await sendMessageWithInject(tab.id, { type: 'COPY_X_POST' });
        $('copyXPostBtn').disabled = false;
        if (res && res.ok) {
          $('previewContent').textContent = `✅ 已复制 X 贴文正文（${res.length} 字）：${res.preview || ''}`;
        } else {
          $('previewContent').textContent = `⚠️ ${(res && res.error) || '未检测到可复制的 X 贴文正文'}`;
        }
      });
    }

    $('prevBtn').addEventListener('click', () => sendBg({ type: 'BG_PREV' }));
    $('nextBtn').addEventListener('click', () => sendBg({ type: 'BG_NEXT' }));
    $('pauseBtn').addEventListener('click', () => sendBg({ type: 'BG_PAUSE' }));
    $('resumeBtn').addEventListener('click', () => sendBg({ type: 'BG_RESUME' }));
    $('stopBtn').addEventListener('click', () => sendBg({ type: 'BG_STOP' }));

    // 实时热更新：引擎切换
    document.querySelectorAll('#engineSwitch .seg-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const engine = btn.dataset.engine;
        const next = await updateSettingsLive({ engine });
        renderSettingsToForm(next);
        await syncSessionState();
      });
    });

    // 实时热更新：语速滑块
    $('rateSlider').addEventListener('input', (e) => {
      const rate = parseFloat(e.target.value);
      $('rateValue').textContent = `${rate.toFixed(1)}x`;
      updateSettingsLive({ rate });
    });

    // 实时热更新：系统语音与中英切音
    $('voiceSelect').addEventListener('change', (e) => {
      updateSettingsLive({ selectedVoice: e.target.value });
    });
    $('autoDetectLangCheck').addEventListener('change', (e) => {
      if ($('azureAutoDetectCheck')) $('azureAutoDetectCheck').checked = e.target.checked;
      updateSettingsLive({ autoDetectLanguage: e.target.checked });
    });

    // 微软语音（Azure Speech F0）配置与实时热更新
    if ($('azureVoiceSelect')) {
      $('azureVoiceSelect').addEventListener('change', (e) => {
        updateSettingsLive({ azureVoice: e.target.value });
      });
    }
    if ($('azureRegionSelect')) {
      $('azureRegionSelect').addEventListener('change', (e) => {
        updateSettingsLive({ azureRegion: e.target.value });
      });
    }
    if ($('azureApiKeyInput')) {
      $('azureApiKeyInput').addEventListener('input', () => {
        if (aiInputDebounce) clearTimeout(aiInputDebounce);
        aiInputDebounce = setTimeout(() => {
          updateSettingsLive({ azureApiKey: $('azureApiKeyInput').value });
        }, 300);
      });
    }
    if ($('azureAutoDetectCheck')) {
      $('azureAutoDetectCheck').addEventListener('change', (e) => {
        $('autoDetectLangCheck').checked = e.target.checked;
        updateSettingsLive({ autoDetectLanguage: e.target.checked });
      });
    }
    if ($('azureFallbackCheck')) {
      $('azureFallbackCheck').addEventListener('change', (e) => {
        $('aiFallbackCheck').checked = e.target.checked;
        updateSettingsLive({ aiFallbackToNative: e.target.checked });
      });
    }
    if ($('testAzureBtn')) {
      $('testAzureBtn').addEventListener('click', async () => {
        const resultEl = $('azureTestResult');
        resultEl.hidden = false;
        resultEl.classList.remove('error');
        resultEl.textContent = '正在请求微软神经网络语音试听...';
        $('testAzureBtn').disabled = true;

        const override = {
          engine: 'azure',
          azureRegion: $('azureRegionSelect').value,
          azureApiKey: $('azureApiKeyInput').value.trim(),
          azureVoice: $('azureVoiceSelect').value,
          rate: parseFloat($('rateSlider').value) || 1.0
        };
        await updateSettingsLive(override);
        const res = await sendBg({ type: 'BG_TEST_AI_TTS', override });
        $('testAzureBtn').disabled = false;

        if (res && res.ok) {
          resultEl.textContent = `✅ 连接成功并开始试听（耗时 ${res.latencyMs}ms）`;
        } else {
          resultEl.classList.add('error');
          resultEl.textContent = `❌ ${(res && res.error) || '连接失败，请检查 Region 与 Speech Key'}`;
        }
      });
    }

    // AI TTS 快捷预设（本地 NeuTTS Mini 1 / OpenAI TTS）
    document.querySelectorAll('#aiPresetRow .preset-pill').forEach(btn => {
      btn.addEventListener('click', async () => {
        const preset = Settings.AI_TTS_PRESETS && Settings.AI_TTS_PRESETS[btn.dataset.preset];
        if (!preset) return;
        const patch = {
          engine: 'openai',
          aiBaseUrl: preset.aiBaseUrl,
          aiModel: preset.aiModel,
          aiVoice: preset.aiVoice
        };
        if (preset.id === 'neutts') {
          patch.aiApiKey = '';
        }
        const next = await updateSettingsLive(patch);
        renderSettingsToForm(next);
        await syncSessionState();
      });
    });

    // AI TTS 配置输入
    if ($('neuTtsVoiceSelect')) {
      $('neuTtsVoiceSelect').addEventListener('change', (e) => {
        $('aiVoiceInput').value = e.target.value;
        updateSettingsLive({ aiVoice: e.target.value });
      });
    }
    ['aiBaseUrlInput', 'aiApiKeyInput', 'aiModelInput', 'aiVoiceInput'].forEach(id => {
      $(id).addEventListener('input', scheduleAiFieldSave);
    });
    $('aiFallbackCheck').addEventListener('change', (e) => {
      if ($('azureFallbackCheck')) $('azureFallbackCheck').checked = e.target.checked;
      updateSettingsLive({ aiFallbackToNative: e.target.checked });
    });

    // 测试 AI TTS 连通性
    $('testAiBtn').addEventListener('click', async () => {
      const resultEl = $('aiTestResult');
      resultEl.hidden = false;
      resultEl.classList.remove('error');
      resultEl.textContent = '正在请求测试音频...';
      $('testAiBtn').disabled = true;

      const isNeu = Settings.isNeuTtsSettings && Settings.isNeuTtsSettings({
        aiBaseUrl: $('aiBaseUrlInput').value.trim(),
        aiModel: $('aiModelInput').value.trim()
      });
      const selectedVoice = (isNeu && $('neuTtsVoiceSelect'))
        ? $('neuTtsVoiceSelect').value
        : ($('aiVoiceInput').value.trim() || 'mei');
      const override = {
        engine: 'openai',
        aiBaseUrl: $('aiBaseUrlInput').value.trim(),
        aiApiKey: $('aiApiKeyInput').value.trim(),
        aiModel: $('aiModelInput').value.trim() || 'neutts-mini-1',
        aiVoice: selectedVoice,
        rate: parseFloat($('rateSlider').value) || 1.0
      };
      await updateSettingsLive(override);
      const res = await sendBg({ type: 'BG_TEST_AI_TTS', override });
      $('testAiBtn').disabled = false;

      if (res && res.ok) {
        resultEl.textContent = `✅ 连接成功并开始试听（耗时 ${res.latencyMs}ms）`;
      } else {
        resultEl.classList.add('error');
        resultEl.textContent = `❌ ${(res && res.error) || '连接失败，请检查 Base URL 与 Key'}`;
      }
    });

    // 听觉清洗与交互偏好
    $('codeBlockSelect').addEventListener('change', (e) => {
      updateSettingsLive({ codeBlockMode: e.target.value });
    });
    $('cleanUrlsCheck').addEventListener('change', (e) => {
      updateSettingsLive({ cleanUrls: e.target.checked });
    });
    $('cleanCitationsCheck').addEventListener('change', (e) => {
      updateSettingsLive({ cleanCitations: e.target.checked });
    });
    $('selectionBubbleCheck').addEventListener('change', (e) => {
      updateSettingsLive({ selectionBubble: e.target.checked });
    });
    $('spotlightCheck').addEventListener('change', (e) => {
      updateSettingsLive({ spotlightMode: e.target.checked });
    });
    $('autoResumeCheck').addEventListener('change', (e) => {
      updateSettingsLive({ autoResumePrompt: e.target.checked });
    });

    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === 'SESSION_STATE_CHANGED' && msg.session) {
        applySessionUi(msg.session);
      }
    });
  }
})();
