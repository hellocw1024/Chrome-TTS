/**
 * [INPUT]: 依赖 globalThis.TTSDomUtils、globalThis.TTSExtractor 与 globalThis.TTSAdapters
 * [OUTPUT]: 向 TTSAdapters 注册 X (x.com / twitter.com) 站点适配器（主贴文识别、长文章支持、正文/评论分段暂停与 Emoji 保真正文复制）
 * [POS]: adapters/ 首个站点特化插件，零侵入扩展主朗读与复制流程
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

(function (root) {
  'use strict';

  const Dom = root.TTSDomUtils;
  const Extractor = root.TTSExtractor;
  const Registry = root.TTSAdapters;

  function isXSite() {
    if (root.__ttsForceXMode) return true;
    const host = (window.location && window.location.hostname) || '';
    return /(^|\.)(x\.com|twitter\.com)$/i.test(host);
  }

  function getXStatusIdFromUrl() {
    const pathname = (window.location && window.location.pathname) || '';
    const m = pathname.match(/\/(?:status|article)\/(\d+)/i);
    return m ? m[1] : '';
  }

  function getDirectTweetTextElements(tweetArticle) {
    if (!tweetArticle) return [];

    const filterPrimary = (nodes) => {
      if (nodes.length <= 1) return nodes;
      const primary = nodes.filter((el) => {
        let cur = el.parentElement;
        while (cur && cur !== tweetArticle) {
          if (cur.getAttribute('role') === 'link' || cur.getAttribute('data-testid') === 'quoteTweet') {
            return false;
          }
          cur = cur.parentElement;
        }
        return true;
      });
      return primary.length > 0 ? primary : [nodes[0]];
    };

    const byTestId = Array.from(tweetArticle.querySelectorAll('[data-testid="tweetText"]'))
      .filter(el => Dom.isElementVisible(el));
    if (byTestId.length > 0) {
      return filterPrimary(byTestId);
    }

    // 2026 X 生产环境移除了 data-testid="tweetText"，正文承载在带 lang 与 dir="auto" 的 div 中
    const byLang = Array.from(tweetArticle.querySelectorAll('div[lang][dir="auto"], [lang][dir="auto"]'))
      .filter(el => Dom.isElementVisible(el) && (el.innerText || '').trim().length > 0);
    const topLevelLang = byLang.filter(el => !byLang.some(other => other !== el && other.contains(el)));
    if (topLevelLang.length > 0) {
      return filterPrimary(topLevelLang);
    }

    return [];
  }

  function getVisibleTweetArticles(primaryRoot) {
    const byTestId = Array.from(primaryRoot.querySelectorAll('article[data-testid="tweet"]'))
      .filter(el => Dom.isElementVisible(el));
    if (byTestId.length > 0) return byTestId;

    // 2026 X 生产环境移除了 data-testid="tweet"，每篇贴文仍为 <main> 下的顶层 <article>
    const allArticles = Array.from(primaryRoot.querySelectorAll('article'))
      .filter(el => Dom.isElementVisible(el));
    return allArticles.filter(el => !allArticles.some(other => other !== el && other.contains(el)));
  }

  function findFocalXPost(startPoint = null) {
    if (!isXSite()) return null;

    const primaryRoot = document.querySelector('[data-testid="primaryColumn"]') ||
      document.querySelector('main') ||
      document;
    const statusId = getXStatusIdFromUrl();

    let pageFocalArticle = null;
    const articleView = primaryRoot.querySelector('[data-testid="twitterArticleReadView"]');
    if (articleView && Dom.isElementVisible(articleView)) {
      pageFocalArticle = articleView.closest('article') || articleView;
    }

    const visibleTweets = getVisibleTweetArticles(primaryRoot);

    if (!pageFocalArticle && statusId && visibleTweets.length > 0) {
      pageFocalArticle = visibleTweets.find((t) =>
        Boolean(t.querySelector(`a[href*="/status/${statusId}/analytics"], a[href*="/status/${statusId}"] time, a[href$="/status/${statusId}"]`))
      ) || visibleTweets.find((t) =>
        Boolean(t.querySelector(`a[href*="/status/${statusId}"]`))
      ) || null;
    }

    if (!pageFocalArticle && visibleTweets.length > 0) {
      // 在信息流页（如 x.com/home），优先选择当前视口内可见的第一篇贴文，避免命中虚拟列表顶部滚出视口的缓存节点
      pageFocalArticle = visibleTweets.find((t) => {
        const rect = t.getBoundingClientRect();
        return rect.height > 0 && rect.bottom > 20;
      }) || visibleTweets[0];
    }

    if (startPoint && startPoint.node) {
      const startEl = startPoint.node.nodeType === Node.ELEMENT_NODE
        ? startPoint.node
        : startPoint.node.parentElement;
      let clickedArticle = startEl && startEl.closest
        ? startEl.closest('article[data-testid="tweet"], [data-testid="twitterArticleReadView"], article')
        : null;

      if (!clickedArticle && startEl && startEl.closest) {
        const cell = startEl.closest('[data-testid="cellInnerDiv"], [role="article"]');
        if (cell) {
          clickedArticle = cell.querySelector('article[data-testid="tweet"], [data-testid="twitterArticleReadView"], article') ||
            (cell.getAttribute('role') === 'article' ? cell : null);
        }
      }

      if (!clickedArticle && Number.isFinite(startPoint.clientY) && visibleTweets.length > 0) {
        clickedArticle = visibleTweets.find((t) => {
          const r = t.getBoundingClientRect();
          return r.height > 0 && startPoint.clientY >= r.top - 8 && startPoint.clientY <= r.bottom + 8;
        }) || visibleTweets.find((t) => {
          const r = t.getBoundingClientRect();
          return r.height > 0 && r.top >= startPoint.clientY - 8;
        }) || null;
      }

      if (clickedArticle) {
        return {
          container: clickedArticle,
          isFeedPage: !statusId,
          primaryRoot
        };
      }
    }

    if (!pageFocalArticle) return null;
    return {
      container: pageFocalArticle,
      isFeedPage: !statusId,
      primaryRoot
    };
  }

  function extractBodyText(point = null) {
    const focal = findFocalXPost(point);
    if (!focal || !focal.container) return '';

    const container = focal.container;
    const richView = container.matches('[data-testid="twitterArticleRichTextView"]')
      ? container
      : container.querySelector('[data-testid="twitterArticleRichTextView"]');

    if (richView && Dom.isElementVisible(richView)) {
      const titleEl = container.querySelector('[data-testid="twitter-article-title"]') ||
        document.querySelector('[data-testid="twitter-article-title"]');
      const title = titleEl && Dom.isElementVisible(titleEl) ? Dom.extractCleanNodeTextWithEmoji(titleEl) : '';
      const body = Dom.extractCleanNodeTextWithEmoji(richView);
      if (title && body && !body.startsWith(title)) {
        return `${title}\n\n${body}`;
      }
      return body || title;
    }

    const tweetTexts = getDirectTweetTextElements(container);
    if (tweetTexts.length > 0) {
      return tweetTexts
        .map(el => Dom.extractCleanNodeTextWithEmoji(el))
        .filter(Boolean)
        .join('\n\n')
        .trim();
    }
    return '';
  }

  function extractSingleXTweetDoc(tweetEl, startPoint = null, opts = {}) {
    if (!tweetEl) return { text: '', runs: [], codeNotices: [] };

    const richView = tweetEl.matches('[data-testid="twitterArticleRichTextView"]')
      ? tweetEl
      : tweetEl.querySelector('[data-testid="twitterArticleRichTextView"]');

    if (richView && Dom.isElementVisible(richView)) {
      const titleEl = tweetEl.querySelector('[data-testid="twitter-article-title"]') ||
        document.querySelector('[data-testid="twitter-article-title"]');
      const hasStart = Boolean(startPoint && startPoint.node);
      const startInTitle = hasStart && titleEl && titleEl.contains(startPoint.node);
      const startInBody = hasStart && (
        richView.contains(startPoint.node) ||
        (startPoint.node.nodeType === Node.ELEMENT_NODE && startPoint.node.contains(richView)) ||
        (Number.isFinite(startPoint.clientY) && richView.getBoundingClientRect().top <= startPoint.clientY + 6)
      );

      let titleDoc = { text: '', runs: [], codeNotices: [] };
      if (titleEl && Dom.isElementVisible(titleEl) && (!hasStart || startInTitle)) {
        titleDoc = Extractor.extractReadableDoc(titleEl, startInTitle ? startPoint : null, opts);
      }
      const bodyDoc = Extractor.extractReadableDoc(richView, startInBody ? startPoint : null, opts);
      return Extractor.concatDocsWithNewline(titleDoc, bodyDoc);
    }

    const tweetTexts = getDirectTweetTextElements(tweetEl);
    if (tweetTexts.length > 0) {
      let combined = { text: '', runs: [], codeNotices: [] };
      let started = !(startPoint && startPoint.node);
      for (const tt of tweetTexts) {
        if (!started) {
          const containsStart = tt.contains(startPoint.node);
          const wrapsText = startPoint.node.nodeType === Node.ELEMENT_NODE && startPoint.node.contains(tt);
          if (containsStart || wrapsText) {
            started = true;
            combined = Extractor.concatDocsWithNewline(combined, Extractor.extractReadableDoc(tt, startPoint, opts));
          } else if (startPoint.node.compareDocumentPosition(tt) & Node.DOCUMENT_POSITION_FOLLOWING) {
            started = true;
            combined = Extractor.concatDocsWithNewline(combined, Extractor.extractReadableDoc(tt, null, opts));
          }
        } else {
          combined = Extractor.concatDocsWithNewline(combined, Extractor.extractReadableDoc(tt, null, opts));
        }
      }
      if (combined.text) return combined;
    }

    return Extractor.extractReadableDoc(tweetEl, startPoint, opts);
  }

  function extractReadingPlan(startPoint = null, opts = {}) {
    const focal = findFocalXPost(startPoint);
    if (!focal || !focal.container) return null;

    const bodyDoc = extractSingleXTweetDoc(focal.container, startPoint, opts);
    if (!bodyDoc || !bodyDoc.text) return null;

    const focalRect = focal.container.getBoundingClientRect();
    const hasVisualLayout = focalRect && focalRect.height > 0;

    const allTweets = getVisibleTweetArticles(focal.primaryRoot)
      .filter(el => el !== focal.container && !focal.container.contains(el));

    const belowTweets = allTweets.filter((t) => {
      if (hasVisualLayout) {
        const r = t.getBoundingClientRect();
        if (r && r.height > 0) {
          return r.top >= focalRect.bottom - 10;
        }
      }
      return Boolean(focal.container.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_FOLLOWING);
    });

    if (hasVisualLayout) {
      belowTweets.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
    }

    const belowDocs = [];
    let belowDoc = { text: '', runs: [], codeNotices: [] };
    for (const t of belowTweets) {
      const replyDoc = extractSingleXTweetDoc(t, null, opts);
      if (replyDoc && replyDoc.text) {
        belowDocs.push(replyDoc);
        belowDoc = Extractor.concatDocsWithNewline(belowDoc, replyDoc);
      }
    }

    return {
      bodyDoc,
      belowDoc,
      belowDocs,
      // 只要当前贴文正文之后还有下方贴文/评论，读完本贴正文即自动暂停；在主页信息流中每读完一篇贴文均暂停等待确认
      shouldPauseAfterBody: belowDocs.length > 0,
      pauseAfterEachBelow: Boolean(focal.isFeedPage),
      pauseBannerMessage: '📌 贴文正文已朗读完毕'
    };
  }

  function shouldShowCopyFab() {
    if (!isXSite()) return false;
    const hasPostRoute = Boolean(getXStatusIdFromUrl());
    const hasArticleView = Boolean(document.querySelector('[data-testid="twitterArticleReadView"]'));
    if (!hasPostRoute && !hasArticleView) return false;
    return Boolean(extractBodyText(null));
  }

  if (Registry && typeof Registry.register === 'function') {
    Registry.register({
      id: 'x',
      label: 'X 贴文正文',
      fabLabel: '📋 复制贴文正文',
      fabTitle: '一键复制当前 X 贴文正文（不含评论与统计）',
      capsuleCopyTitle: '快速复制 X 贴文正文',
      match: isXSite,
      extractBodyText,
      extractReadingPlan,
      shouldShowCopyFab
    });
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
