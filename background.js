// background.js - 注册右键菜单并转发朗读指令

const MENU_READ_FROM_CURSOR = 'tts_read_from_cursor';
const MENU_READ_ARTICLE = 'tts_read_article';

function setupContextMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_READ_FROM_CURSOR,
      title: '从此处开始往下朗读',
      contexts: ['page', 'selection']
    });
    chrome.contextMenus.create({
      id: MENU_READ_ARTICLE,
      title: '朗读网页正文（从头开始）',
      contexts: ['page', 'selection']
    });
  });
}

chrome.runtime.onInstalled.addListener(setupContextMenus);
chrome.runtime.onStartup.addListener(setupContextMenus);

async function sendToTabWithInject(tabId, message) {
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

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab || !tab.id) return;

  const stored = await chrome.storage.local.get(['rate', 'selectedVoice']);
  const rate = stored.rate ? parseFloat(stored.rate) : 1.0;
  const voiceName = stored.selectedVoice || 'auto';

  try {
    if (info.menuItemId === MENU_READ_FROM_CURSOR) {
      await sendToTabWithInject(tab.id, {
        type: 'READ_FROM_LAST_CONTEXT',
        rate,
        voiceName
      });
    } else if (info.menuItemId === MENU_READ_ARTICLE) {
      await sendToTabWithInject(tab.id, {
        type: 'READ_PAGE',
        rate,
        voiceName
      });
    }
  } catch (e) {
    // 浏览器内置页面（如 chrome://）无法注入脚本，静默忽略
  }
});
