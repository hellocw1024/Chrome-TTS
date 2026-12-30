#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

function listAllJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'tasks') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listAllJsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out.sort();
}

function testManifestAndSyntax() {
  const manifestPath = path.join(ROOT, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const Settings = require(path.join(ROOT, 'lib/settings.js'));

  assert.strictEqual(manifest.manifest_version, 3);
  assert.deepStrictEqual(
    manifest.content_scripts[0].js,
    Settings.CONTENT_SCRIPT_FILES,
    'manifest.json content_scripts[0].js must stay strictly equal to Settings.CONTENT_SCRIPT_FILES'
  );

  for (const rel of Settings.CONTENT_SCRIPT_FILES) {
    assert(fs.existsSync(path.join(ROOT, rel)), `Missing content script file: ${rel}`);
  }

  const jsFiles = listAllJsFiles(ROOT);
  for (const file of jsFiles) {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  }
  console.log(`  [PASS] manifest contract & syntax check (${jsFiles.length} JS files)`);
}

function testSettings() {
  const S = require(path.join(ROOT, 'lib/settings.js'));

  const legacy = S.normalizeSettings(null, { rate: '1.4', selectedVoice: 'Tingting' });
  assert.strictEqual(legacy.rate, 1.4);
  assert.strictEqual(legacy.selectedVoice, 'Tingting');
  assert.strictEqual(legacy.selectionBubble, true);
  assert.strictEqual(legacy.spotlightMode, false);

  assert.strictEqual(S.stepRate(1.0, 1), 1.25);
  assert.strictEqual(S.stepRate(1.25, -1), 1.0);
  assert.strictEqual(S.stepRate(0.5, -1), 0.5);
  assert.strictEqual(S.stepRate(2.5, 1), 2.5);
  assert.strictEqual(S.stepRate(1.15, 1), 1.25);
  assert.strictEqual(S.stepRate(1.15, -1), 1.0);
  assert.strictEqual(S.formatRate(1), '1.0x');
  assert.strictEqual(S.formatRate(1.25), '1.25x');

  // 微软神经语音目录与三引擎 Schema 校验
  assert(Array.isArray(S.MICROSOFT_VOICES) && S.MICROSOFT_VOICES.length >= 12);
  assert(S.MICROSOFT_VOICES.some(v => v.id === 'zh-CN-XiaoxiaoNeural'));
  assert(S.MICROSOFT_VOICES.some(v => v.id === 'zh-CN-YunxiNeural'));
  assert(S.MICROSOFT_VOICES.some(v => v.id === 'en-US-AvaNeural'));
  const az = S.normalizeSettings({ engine: 'azure', azureRegion: 'EastAsia', azureVoice: 'zh-CN-YunxiNeural' });
  assert.strictEqual(az.engine, 'azure');
  assert.strictEqual(az.azureRegion, 'eastasia');
  assert.strictEqual(az.azureVoice, 'zh-CN-YunxiNeural');
  assert.strictEqual(S.isOffscreenEngine('azure'), true);
  assert.strictEqual(S.isOffscreenEngine('openai'), true);
  assert.strictEqual(S.isOffscreenEngine('native'), false);
  assert.strictEqual(S.getEngineLabel('azure'), '微软语音');
  assert.strictEqual(S.getEngineShortLabel('azure'), '微软');

  // 本地 NeuTTS 预设与识别校验
  assert.strictEqual(S.AI_TTS_PRESETS.neutts.aiBaseUrl, 'http://127.0.0.1:8766/v1/audio/speech');
  assert.strictEqual(S.AI_TTS_PRESETS.neutts.aiModel, 'neutts-mini-1');
  assert.strictEqual(S.AI_TTS_PRESETS.neutts.aiVoice, 'mei');
  assert.deepStrictEqual(S.NEUTTS_VOICES.map(v => v.id), ['mei', 'wei', 'hao']);
  assert.strictEqual(S.isNeuTtsSettings(S.DEFAULT_SETTINGS), true);
  assert.strictEqual(S.detectAiPreset(S.DEFAULT_SETTINGS), 'neutts');
  assert.strictEqual(S.detectAiPreset(S.AI_TTS_PRESETS.openai), 'openai');
  console.log('  [PASS] lib/settings.js unit tests');
}

function testTextEngine() {
  const TE = require(path.join(ROOT, 'lib/text-engine.js'));

  assert.strictEqual(TE.detectSentenceLanguage('今天天气真好，适合听播客。'), 'zh');
  assert.strictEqual(TE.detectSentenceLanguage('This is a pure English sentence about Chrome extensions.'), 'en');
  assert.strictEqual(TE.detectSentenceLanguage('我们在 Chrome 里测试 English words 混排。'), 'zh');

  const raw = '请参考文档 https://github.com/example/very-long-repo [1,2]，核心原理非常清晰。';
  const sanitized = TE.sanitizeForSpeech(raw, { cleanUrls: true, cleanCitations: true });
  assert(!sanitized.spokenText.includes('https://'));
  assert(!sanitized.spokenText.includes('[1,2]'));
  const idx = sanitized.spokenText.indexOf('核心原理');
  const mapped = TE.mapSpokenRangeToDisplay(
    { text: raw, spokenToDisplay: sanitized.spokenToDisplay },
    idx,
    4
  );
  assert.strictEqual(raw.slice(mapped.start, mapped.start + mapped.length), '核心原理');

  const sents = TE.splitDocIntoSentences({
    text: '第一句[1]。Second English sentence! 第三句。\n第二段内容。',
    runs: []
  });
  assert.strictEqual(sents.length, 4);
  assert.strictEqual(sents[0].spokenText, '第一句。');
  assert.strictEqual(sents[1].lang, 'en');

  assert.strictEqual(
    TE.normalizePageUrl('https://example.com/post?id=42&utm_source=x&spm=1#top'),
    'https://example.com/post?id=42'
  );
  assert.strictEqual(TE.formatDuration(45), '45秒');
  assert.strictEqual(TE.formatDuration(125), '2:05');
  console.log('  [PASS] lib/text-engine.js unit tests');
}

function testAdapterRegistry() {
  const sandbox = { console };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'adapters/registry.js'), 'utf8'), ctx);

  sandbox.TTSAdapters.register({
    id: 'demo',
    match: () => true,
    extractBodyText: () => 'demo body',
    shouldShowCopyFab: () => true
  });
  assert.strictEqual(sandbox.TTSAdapters.getActiveAdapter().id, 'demo');
  assert.strictEqual(sandbox.TTSAdapters.extractCopyText(), 'demo body');
  assert.strictEqual(sandbox.TTSAdapters.shouldShowCopyFab(), true);
  console.log('  [PASS] adapters/registry.js unit tests');
}

function testBackgroundContextMenuConcurrency() {
  return new Promise((resolve, reject) => {
    const ids = new Set();
    const createdList = [];
    let onInstalledCb = null;
    let onStartupCb = null;
    let onClickedCb = null;
    let sentToTab = null;
    let dupErrors = 0;

    const sandbox = {
      console,
      setTimeout,
      clearTimeout,
      importScripts(...files) {
        for (const f of files) {
          vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), ctx);
        }
      },
      chrome: {
        contextMenus: {
          removeAll(cb) { setTimeout(() => { ids.clear(); cb(); }, 8); },
          create(opts, cb) {
            if (ids.has(opts.id)) dupErrors++;
            ids.add(opts.id);
            createdList.push(opts);
            if (cb) setTimeout(cb, 4);
          },
          onClicked: { addListener(fn) { onClickedCb = fn; } }
        },
        runtime: {
          lastError: null,
          onInstalled: { addListener(fn) { onInstalledCb = fn; } },
          onStartup: { addListener(fn) { onStartupCb = fn; } },
          onMessage: { addListener() {} },
          sendMessage() { return Promise.resolve(); }
        },
        commands: { onCommand: { addListener() {} } },
        tabs: {
          onRemoved: { addListener() {} },
          sendMessage(tabId, msg) { sentToTab = { tabId, msg }; return Promise.resolve({ ok: true }); }
        },
        storage: { local: { get() { return Promise.resolve({}); } } },
        action: { setBadgeText() { return Promise.resolve(); }, setBadgeBackgroundColor() { return Promise.resolve(); } }
      }
    };
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;
    const ctx = vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8'), ctx);

    onInstalledCb();
    onStartupCb();

    setTimeout(async () => {
      try {
        assert.strictEqual(dupErrors, 0, 'Duplicate contextMenu id created under concurrent startup');
        assert.strictEqual(ids.size, 1, 'Must register exactly 1 top-level context menu item');
        const last = createdList[createdList.length - 1];
        assert.strictEqual(last.title, '从此处开始往下朗读');
        assert.deepStrictEqual(Array.from(last.contexts), ['page', 'selection', 'link']);

        await onClickedCb({ menuItemId: last.id }, { id: 42 });
        assert.strictEqual(sentToTab.tabId, 42);
        assert.strictEqual(sentToTab.msg.type, 'READ_FROM_LAST_CONTEXT');
        console.log('  [PASS] background.js contextMenu concurrency & dispatch test');
        resolve();
      } catch (err) {
        reject(err);
      }
    }, 80);
  });
}

async function main() {
  console.log('Running Chrome-TTS unit & contract gate...');
  testManifestAndSyntax();
  testSettings();
  testTextEngine();
  testAdapterRegistry();
  await testBackgroundContextMenuConcurrency();
  console.log('ALL UNIT & CONTRACT TESTS PASSED!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
