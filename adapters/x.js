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
    const all = Array.from(tweetArticle.querySelectorAll('[data-testid="tweetText"]'))
      .filter(el => Dom.isElementVisible(el));
    if (all.length <= 1) return all;
    const primary = all.filter((el) => {
      let cur = el.parentElement;
      while (cur && cur !== tweetArticle) {
        if (cur.getAttribute('role') === 'link' || cur.getAttribute('data-testid') === 'quoteTweet') {
          return false;
        }
        cur = cur.parentElement;
      }
      return true;
    });
    return primary.length > 0 ? primary : [all[0]];
  }

  function findFocalXPost(startPoint = null) {
    if (!isXSite()) return null;

    const primaryRoot = document.querySelector('[data-testid="primaryColumn"]') || document;
    const statusId = getXStatusIdFromUrl();

    let pageFocalArticle = null;
    const articleView = primaryRoot.querySelector('[data-testid="twitterArticleReadView"]');
    if (articleView && Dom.isElementVisible(articleView)) {
      pageFocalArticle = articleView.closest('article[data-testid="tweet"]') || articleView;
    }

    const visibleTweets = Array.from(primaryRoot.querySelectorAll('article[data-testid="tweet"]'))
      .filter(el => Dom.isElementVisible(el));

    if (!pageFocalArticle && statusId && visibleTweets.length > 0) {
      pageFocalArticle = visibleTweets.find((t) =>
        Boolean(t.querySelector(`a[href*="/status/${statusId}/analytics"], a[href*="/status/${statusId}"] time`))
      ) || visibleTweets.find((t) =>
        Boolean(t.querySelector(`a[href*="/status/${statusId}"]`))
      ) || null;
    }

    if (!pageFocalArticle && visibleTweets.length > 0) {
      pageFocalArticle = visibleTweets[0];
    }

    if (startPoint && startPoint.node) {
      const startEl = startPoint.node.nodeType === Node.ELEMENT_NODE
        ? startPoint.node
        : startPoint.node.parentElement;
      const clickedArticle = startEl && startEl.closest
        ? startEl.closest('article[data-testid="tweet"], [data-testid="twitterArticleReadView"]')
        : null;

      if (clickedArticle) {
        const isBelowPageFocal = Boolean(
          statusId &&
          pageFocalArticle &&
          clickedArticle !== pageFocalArticle &&
          !pageFocalArticle.contains(clickedArticle) &&
          (pageFocalArticle.compareDocumentPosition(clickedArticle) & Node.DOCUMENT_POSITION_FOLLOWING)
        );
        return {
          container: clickedArticle,
          isReplyStart: isBelowPageFocal,
          primaryRoot
        };
      }
    }

    if (!pageFocalArticle) return null;
    return {
      container: pageFocalArticle,
      isReplyStart: false,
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
      const startInBody = hasStart && richView.contains(startPoint.node);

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
          if (tt.contains(startPoint.node)) {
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

    const allTweets = Array.from(focal.primaryRoot.querySelectorAll('article[data-testid="tweet"]'))
      .filter(el => Dom.isElementVisible(el));

    let belowDoc = { text: '', runs: [], codeNotices: [] };
    for (const t of allTweets) {
      if (t === focal.container || focal.container.contains(t)) continue;
      if (focal.container.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_FOLLOWING) {
        const replyDoc = extractSingleXTweetDoc(t, null, opts);
        if (replyDoc && replyDoc.text) {
          belowDoc = Extractor.concatDocsWithNewline(belowDoc, replyDoc);
        }
      }
    }

    return {
      bodyDoc,
      belowDoc,
      shouldPauseAfterBody: !focal.isReplyStart && Boolean(belowDoc.text),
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
