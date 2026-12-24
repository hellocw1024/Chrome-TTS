/**
 * [INPUT]: 无外部强依赖，由各站点适配器在页面加载时注册自身
 * [OUTPUT]: 导出 globalThis.TTSAdapters（站点适配器注册表与统一调度契约）
 * [POS]: adapters/ 核心插件化总线，使 content.js 与 UI 零耦合调用各站点特化能力
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

(function (root) {
  'use strict';

  const adapters = [];

  function register(adapter) {
    if (!adapter || !adapter.id || typeof adapter.match !== 'function') return;
    const idx = adapters.findIndex(a => a.id === adapter.id);
    if (idx >= 0) {
      adapters[idx] = adapter;
    } else {
      adapters.push(adapter);
    }
  }

  function getActiveAdapter() {
    for (const adapter of adapters) {
      try {
        if (adapter.match()) return adapter;
      } catch (_) {}
    }
    return null;
  }

  function getReadingPlan(startPoint, opts) {
    const adapter = getActiveAdapter();
    if (!adapter || typeof adapter.extractReadingPlan !== 'function') return null;
    return adapter.extractReadingPlan(startPoint, opts);
  }

  function extractCopyText(point) {
    const adapter = getActiveAdapter();
    if (!adapter || typeof adapter.extractBodyText !== 'function') return '';
    return adapter.extractBodyText(point);
  }

  function shouldShowCopyFab() {
    const adapter = getActiveAdapter();
    if (!adapter || typeof adapter.shouldShowCopyFab !== 'function') return false;
    return Boolean(adapter.shouldShowCopyFab());
  }

  root.TTSAdapters = {
    register,
    getActiveAdapter,
    getReadingPlan,
    extractCopyText,
    shouldShowCopyFab
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
