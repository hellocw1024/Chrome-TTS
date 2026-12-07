// popup.js - 弹窗逻辑

const $ = (id) => document.getElementById(id);

let currentState = 'idle'; // idle | playing | paused
let voices = [];

document.addEventListener('DOMContentLoaded', async () => {
  loadVoices();
  bindEvents();
  await loadSelectedText();
  await syncState();
});

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

// 发送消息给当前标签页；如果内容脚本尚未注入，自动注入后重试
async function sendMessageWithInject(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (err) {
    await chrome.scripting.insertCSS({
      target: { tabId },
      files: ['content.css']
    });
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content.js']
    });
    return await chrome.tabs.sendMessage(tabId, message);
  }
}

function getPlaybackOptions() {
  return {
    rate: parseFloat($('rateSlider').value),
    voiceName: $('voiceSelect').value
  };
}

// 加载语音列表
function loadVoices() {
  voices = speechSynthesis.getVoices();
  populateVoiceSelect(voices);

  speechSynthesis.onvoiceschanged = () => {
    voices = speechSynthesis.getVoices();
    populateVoiceSelect(voices);
  };
}

// 填充语音下拉框
function populateVoiceSelect(voiceList) {
  const select = $('voiceSelect');
  select.innerHTML = '<option value="auto">自动选择最佳中文语音</option>';

  const zhVoices = voiceList.filter(v => v.lang.startsWith('zh'));
  const otherVoices = voiceList.filter(v => !v.lang.startsWith('zh'));

  zhVoices.forEach(v => {
    const opt = document.createElement('option');
    opt.value = v.name;
    opt.textContent = `${v.name} (${v.lang})`;
    select.appendChild(opt);
  });

  if (otherVoices.length > 0) {
    const group = document.createElement('optgroup');
    group.label = '其他语言';
    otherVoices.forEach(v => {
      const opt = document.createElement('option');
      opt.value = v.name;
      opt.textContent = `${v.name} (${v.lang})`;
      group.appendChild(opt);
    });
    select.appendChild(group);
  }

  chrome.storage.local.get(['selectedVoice'], (result) => {
    if (result.selectedVoice) {
      select.value = result.selectedVoice;
    }
  });
}

// 加载当前选中的文字预览
async function loadSelectedText() {
  try {
    const tab = await getActiveTab();
    if (!tab || !tab.id) return;
    const response = await sendMessageWithInject(tab.id, { type: 'GET_SELECTED_TEXT' });
    if (response && response.text) {
      $('previewContent').textContent = response.text.slice(0, 200) + (response.text.length > 200 ? '...' : '');
      $('playSelectedBtn').disabled = false;
    } else {
      $('previewContent').textContent = '点「朗读正文」从头读；点「从光标处朗读」在网页上点选起点，或右键文字直接开始。';
      $('playSelectedBtn').disabled = true;
    }
  } catch (e) {
    $('previewContent').textContent = '当前页面不支持朗读（例如浏览器设置页或应用商店页）。';
    $('playSelectedBtn').disabled = true;
    $('readPageBtn').disabled = true;
    $('readFromCursorBtn').disabled = true;
  }
}

// 绑定事件
function bindEvents() {
  // 朗读正文（自动识别正文，从头开始）
  $('readPageBtn').addEventListener('click', async () => {
    const tab = await getActiveTab();
    if (!tab || !tab.id) return;
    const res = await sendMessageWithInject(tab.id, {
      type: 'READ_PAGE',
      ...getPlaybackOptions()
    });
    if (res && res.ok) {
      updateState('playing');
    }
  });

  // 从光标处朗读（进入网页点选模式，并关闭弹窗方便点击）
  $('readFromCursorBtn').addEventListener('click', async () => {
    const tab = await getActiveTab();
    if (!tab || !tab.id) return;
    await sendMessageWithInject(tab.id, {
      type: 'START_PICK_MODE',
      ...getPlaybackOptions()
    });
    window.close();
  });

  // 朗读选中文字
  $('playSelectedBtn').addEventListener('click', async () => {
    const tab = await getActiveTab();
    if (!tab || !tab.id) return;
    const res = await sendMessageWithInject(tab.id, {
      type: 'PLAY_SELECTED',
      ...getPlaybackOptions()
    });
    if (res && res.ok) {
      updateState('playing');
    }
  });

  // 暂停
  $('pauseBtn').addEventListener('click', async () => {
    const tab = await getActiveTab();
    if (!tab || !tab.id) return;
    await sendMessageWithInject(tab.id, { type: 'PAUSE' });
    updateState('paused');
  });

  // 继续
  $('resumeBtn').addEventListener('click', async () => {
    const tab = await getActiveTab();
    if (!tab || !tab.id) return;
    await sendMessageWithInject(tab.id, { type: 'RESUME' });
    updateState('playing');
  });

  // 停止
  $('stopBtn').addEventListener('click', async () => {
    const tab = await getActiveTab();
    if (!tab || !tab.id) return;
    await sendMessageWithInject(tab.id, { type: 'STOP' });
    updateState('idle');
  });

  // 语速滑块
  $('rateSlider').addEventListener('input', (e) => {
    $('rateValue').textContent = parseFloat(e.target.value).toFixed(1) + 'x';
    chrome.storage.local.set({ rate: e.target.value });
  });

  // 语音选择
  $('voiceSelect').addEventListener('change', (e) => {
    chrome.storage.local.set({ selectedVoice: e.target.value });
  });

  // 恢复保存的语速
  chrome.storage.local.get(['rate'], (result) => {
    if (result.rate) {
      $('rateSlider').value = result.rate;
      $('rateValue').textContent = parseFloat(result.rate).toFixed(1) + 'x';
    }
  });
}

// 同步当前状态
async function syncState() {
  try {
    const tab = await getActiveTab();
    if (!tab || !tab.id) return;
    const response = await sendMessageWithInject(tab.id, { type: 'GET_STATE' });
    if (response) {
      updateState(response.state);
    }
  } catch (e) {
    // 忽略无法注入的内置页面
  }
}

// 更新UI状态
function updateState(state) {
  currentState = state;
  const dot = $('statusDot');
  const text = $('statusText');
  const pauseBtn = $('pauseBtn');
  const resumeBtn = $('resumeBtn');
  const stopBtn = $('stopBtn');

  dot.className = 'dot';
  pauseBtn.disabled = true;
  resumeBtn.disabled = true;
  stopBtn.disabled = true;

  switch (state) {
    case 'playing':
      dot.classList.add('playing');
      text.textContent = '朗读中...';
      pauseBtn.disabled = false;
      stopBtn.disabled = false;
      break;
    case 'paused':
      dot.classList.add('paused');
      text.textContent = '已暂停';
      resumeBtn.disabled = false;
      stopBtn.disabled = false;
      break;
    default:
      text.textContent = '就绪';
      break;
  }
}
