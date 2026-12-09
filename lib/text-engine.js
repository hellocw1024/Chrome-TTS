// lib/text-engine.js - 零依赖文本引擎：语言检测、听觉清洗与偏移映射、句子切分、词分段、时长估算

(function (root) {
  'use strict';

  const wordSegmenterZh = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('zh', { granularity: 'word' })
    : null;

  const wordSegmenterEn = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('en', { granularity: 'word' })
    : null;

  // ---------- 语言检测 ----------

  function detectSentenceLanguage(text) {
    if (!text) return 'zh';
    let cjk = 0;
    let latin = 0;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (
        (code >= 0x4E00 && code <= 0x9FFF) ||
        (code >= 0x3400 && code <= 0x4DBF) ||
        (code >= 0xF900 && code <= 0xFAFF)
      ) {
        cjk++;
      } else if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
        latin++;
      }
    }
    if (cjk === 0 && latin === 0) return 'zh';
    if (cjk === 0 && latin > 0) return 'en';
    if (latin === 0 && cjk > 0) return 'zh';
    // 每个英文词平均约 5 个字母；当拉丁字母数远大于汉字数（且汉字极少）时按英语朗读
    const enWordEquiv = latin / 4.5;
    if (enWordEquiv > cjk * 2.4 && cjk <= 3) {
      return 'en';
    }
    return 'zh';
  }

  // ---------- 听觉文本清洗（保留 spokenText -> displayText 字符偏移映射） ----------

  // 将展示原文清洗为更适合朗读的口语文本，同时返回 spokenToDisplay 索引映射表
  function sanitizeForSpeech(displayText, opts = {}) {
    const cleanUrls = opts.cleanUrls !== false;
    const cleanCitations = opts.cleanCitations !== false;
    const text = displayText || '';
    if (!text) {
      return { spokenText: '', spokenToDisplay: [] };
    }

    // 收集需要替换或过滤的区间 { start, end, replacement }
    const replacements = [];

    if (cleanUrls) {
      const urlRe = /(?:https?:\/\/|www\.)[^\s\u4e00-\u9fff\u3000-\u303f\uff00-\uffef<>)"'\]\}]+/gi;
      let m;
      while ((m = urlRe.exec(text)) !== null) {
        replacements.push({
          start: m.index,
          end: m.index + m[0].length,
          replacement: ' 链接 '
        });
      }
    }

    if (cleanCitations) {
      // 学术引用角标，如 [1], [2,3], [1-4], [ 12 ]
      const citeRe = /\[\s*\d+(?:\s*[-–,，]\s*\d+)*\s*\]/g;
      let m;
      while ((m = citeRe.exec(text)) !== null) {
        replacements.push({
          start: m.index,
          end: m.index + m[0].length,
          replacement: ''
        });
      }
    }

    // 连续装饰符号如 "=====", "-----", "*****"
    const decoRe = /[=_\-*~#•·—–]{3,}/g;
    let dm;
    while ((dm = decoRe.exec(text)) !== null) {
      replacements.push({
        start: dm.index,
        end: dm.index + dm[0].length,
        replacement: ' '
      });
    }

    // 按起始位置排序并去除重叠区间
    replacements.sort((a, b) => a.start - b.start || b.end - a.end);
    const merged = [];
    for (const r of replacements) {
      const prev = merged[merged.length - 1];
      if (!prev || r.start >= prev.end) {
        merged.push(r);
      }
    }

    const outChars = [];
    const map = [];

    const pushChar = (ch, displayIdx) => {
      // 合并多余连续空白，避免口语中出现奇怪停顿
      if (/\s/.test(ch)) {
        if (outChars.length === 0 || outChars[outChars.length - 1] === ' ') return;
        outChars.push(' ');
        map.push(displayIdx);
        return;
      }
      outChars.push(ch);
      map.push(displayIdx);
    };

    let cursor = 0;
    for (const r of merged) {
      while (cursor < r.start) {
        pushChar(text[cursor], cursor);
        cursor++;
      }
      if (r.replacement) {
        const spanLen = Math.max(1, r.end - r.start);
        for (let k = 0; k < r.replacement.length; k++) {
          const mappedIdx = r.start + Math.min(spanLen - 1, Math.floor((k / r.replacement.length) * spanLen));
          pushChar(r.replacement[k], mappedIdx);
        }
      }
      cursor = r.end;
    }
    while (cursor < text.length) {
      pushChar(text[cursor], cursor);
      cursor++;
    }

    // 去掉尾部多余空格
    while (outChars.length > 0 && outChars[outChars.length - 1] === ' ') {
      outChars.pop();
      map.pop();
    }

    const spokenText = outChars.join('');
    if (!spokenText.trim()) {
      // 如果整句全被清洗掉了（例如纯 URL 句），保留简化播报并映射到句首
      if (merged.length > 0 && cleanUrls) {
        return {
          spokenText: '链接',
          spokenToDisplay: [0, Math.min(text.length - 1, 1)]
        };
      }
      return { spokenText: '', spokenToDisplay: [] };
    }

    return { spokenText, spokenToDisplay: map };
  }

  function mapSpokenRangeToDisplay(sentence, spokenStart, spokenLength) {
    const displayLen = sentence && sentence.text ? sentence.text.length : 0;
    if (displayLen === 0) return { start: 0, length: 0 };

    const map = sentence.spokenToDisplay;
    if (!map || map.length === 0) {
      const s = Math.max(0, Math.min(displayLen - 1, spokenStart));
      const len = Math.max(1, Math.min(displayLen - s, spokenLength || 1));
      return { start: s, length: len };
    }

    const sIdx = Math.max(0, Math.min(map.length - 1, spokenStart));
    const eSpoken = Math.max(sIdx, Math.min(map.length - 1, sIdx + Math.max(1, spokenLength || 1) - 1));
    const dStart = Math.max(0, Math.min(displayLen - 1, map[sIdx]));
    const dEnd = Math.max(dStart + 1, Math.min(displayLen, map[eSpoken] + 1));
    return { start: dStart, length: dEnd - dStart };
  }

  // ---------- 词分段与朗读耗时权重 ----------

  function buildWordSegments(text, lang = 'zh') {
    const segments = [];
    const seg = lang === 'en' ? (wordSegmenterEn || wordSegmenterZh) : wordSegmenterZh;
    if (seg) {
      for (const item of seg.segment(text)) {
        if (!item.segment) continue;
        segments.push({
          start: item.index,
          end: item.index + item.segment.length,
          isWordLike: Boolean(item.isWordLike)
        });
      }
      return segments;
    }

    const fallbackRe = /[A-Za-z0-9'-]+|[\u3400-\u9FFF\uF900-\uFAFF]|\s+|[^\s]/g;
    let m;
    while ((m = fallbackRe.exec(text)) !== null) {
      segments.push({
        start: m.index,
        end: m.index + m[0].length,
        isWordLike: /[A-Za-z0-9\u3400-\u9FFF\uF900-\uFAFF]/.test(m[0])
      });
    }
    return segments;
  }

  function getCharReadingWeight(ch) {
    if (!ch) return 0.5;
    if (/[\u3400-\u9FFF\uF900-\uFAFF]/.test(ch)) return 1.0;
    if (/[A-Za-z0-9]/.test(ch)) return 0.32;
    if (/[。！？!?…\.]/.test(ch)) return 1.7;
    if (/[，,、：:；;]/.test(ch)) return 1.1;
    if (/\s/.test(ch)) return 0.15;
    return 0.45;
  }

  function buildCharWeights(text) {
    const weights = new Float32Array(text.length + 1);
    let total = 0;
    for (let i = 0; i < text.length; i++) {
      weights[i] = total;
      total += getCharReadingWeight(text[i]);
    }
    weights[text.length] = total;
    return { charWeights: weights, totalWeight: total };
  }

  function findCharIndexForWeight(charWeights, minIdx, targetWeight) {
    const maxChar = charWeights.length - 2;
    if (maxChar < 0) return 0;
    let lo = Math.max(0, Math.min(maxChar, minIdx));
    let hi = maxChar;
    let ans = lo;

    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (charWeights[mid] <= targetWeight) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  // ---------- 句子分割（完整保留 DOM runs 偏移映射） ----------

  function trimSliceRange(str, start, end) {
    let s = start;
    let e = end;
    while (s < e && /\s/.test(str[s])) s++;
    while (e > s && /\s/.test(str[e - 1])) e--;
    return { start: s, end: e };
  }

  function splitRangeByRegex(str, start, end, regex) {
    const slice = str.slice(start, end);
    const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`;
    const re = new RegExp(regex.source, flags);
    const parts = [];
    let last = 0;
    let match;

    while ((match = re.exec(slice)) !== null) {
      const idx = match.index;
      if (idx > last) {
        parts.push({ start: start + last, end: start + idx });
      }
      last = idx + match[0].length;
      if (match[0].length === 0) {
        re.lastIndex++;
      }
    }

    if (last < slice.length) {
      parts.push({ start: start + last, end });
    }
    return parts;
  }

  function splitLongRange(str, start, end, maxLen = 180) {
    const trimmed = trimSliceRange(str, start, end);
    if (trimmed.start >= trimmed.end) return [];
    if (trimmed.end - trimmed.start <= maxLen) return [trimmed];

    const subParts = splitRangeByRegex(str, trimmed.start, trimmed.end, /(?<=[，,、：:])/g);
    const result = [];
    let bufStart = -1;
    let bufEnd = -1;

    const flushBuf = () => {
      if (bufStart !== -1 && bufEnd > bufStart) {
        const clean = trimSliceRange(str, bufStart, bufEnd);
        if (clean.start < clean.end) result.push(clean);
      }
      bufStart = -1;
      bufEnd = -1;
    };

    for (const part of subParts) {
      const partLen = part.end - part.start;
      if (bufStart !== -1 && (part.end - bufStart) <= maxLen) {
        bufEnd = part.end;
      } else if (bufStart === -1 && partLen <= maxLen) {
        bufStart = part.start;
        bufEnd = part.end;
      } else {
        flushBuf();
        if (partLen > maxLen) {
          for (let i = part.start; i < part.end; i += maxLen) {
            const clean = trimSliceRange(str, i, Math.min(part.end, i + maxLen));
            if (clean.start < clean.end) result.push(clean);
          }
        } else {
          bufStart = part.start;
          bufEnd = part.end;
        }
      }
    }
    flushBuf();
    return result;
  }

  function sliceRuns(runs, sliceStart, sliceEnd) {
    if (!runs || runs.length === 0) return [];
    const sliced = [];

    for (const run of runs) {
      if (run.textEnd <= sliceStart) continue;
      if (run.textStart >= sliceEnd) break;

      const ovStart = Math.max(run.textStart, sliceStart);
      const ovEnd = Math.min(run.textEnd, sliceEnd);
      if (ovStart >= ovEnd) continue;

      let nodeStart = run.nodeStart;
      let nodeEnd = run.nodeEnd;
      if (!run.collapsed) {
        nodeStart = run.nodeStart + (ovStart - run.textStart);
        nodeEnd = run.nodeStart + (ovEnd - run.textStart);
      }

      sliced.push({
        textStart: ovStart - sliceStart,
        textEnd: ovEnd - sliceStart,
        node: run.node,
        nodeStart,
        nodeEnd,
        collapsed: run.collapsed,
        isCodeNotice: Boolean(run.isCodeNotice)
      });
    }
    return sliced;
  }

  function buildSentenceRecord(displayText, runs, opts = {}) {
    const isCodeNotice = Boolean(opts.isCodeNotice);
    const { spokenText, spokenToDisplay } = isCodeNotice
      ? { spokenText: opts.spokenOverride || displayText, spokenToDisplay: [] }
      : sanitizeForSpeech(displayText, opts);

    if (!spokenText || !spokenText.trim()) return null;

    const lang = detectSentenceLanguage(spokenText);
    const { charWeights, totalWeight } = buildCharWeights(spokenText);
    const segments = buildWordSegments(displayText, lang);
    const spokenSegments = buildWordSegments(spokenText, lang);

    return {
      text: displayText,          // 页面展示原文（与 DOM runs 严格对齐）
      spokenText,                 // 清洗后送给 TTS 朗读的文本
      spokenToDisplay,            // spokenText[i] -> displayText index
      runs: runs || [],
      segments,
      spokenSegments,
      lang,
      charWeights,
      totalWeight,
      isCodeNotice
    };
  }

  function splitDocIntoSentences(doc, opts = {}) {
    const text = typeof doc === 'string' ? doc : (doc && doc.text ? doc.text : '');
    const runs = typeof doc === 'string' ? [] : (doc && doc.runs ? doc.runs : []);
    const codeNotices = typeof doc === 'object' && doc && doc.codeNotices ? doc.codeNotices : [];
    if (!text.trim()) return [];

    // 用 Map 快速查找某个段落是否是代码块占位提示
    const noticeByStart = new Map();
    for (const notice of codeNotices) {
      noticeByStart.set(notice.textStart, notice);
    }

    const paraRanges = splitRangeByRegex(text, 0, text.length, /\n+/g);
    const result = [];

    for (const para of paraRanges) {
      const cleanPara = trimSliceRange(text, para.start, para.end);
      if (cleanPara.start >= cleanPara.end) continue;

      const codeNotice = noticeByStart.get(cleanPara.start);
      if (codeNotice && cleanPara.end === codeNotice.textEnd) {
        const rec = buildSentenceRecord(
          text.slice(cleanPara.start, cleanPara.end),
          sliceRuns(runs, cleanPara.start, cleanPara.end),
          { ...opts, isCodeNotice: true, spokenOverride: codeNotice.spokenText }
        );
        if (rec) result.push(rec);
        continue;
      }

      const sentenceRanges = splitRangeByRegex(
        text,
        cleanPara.start,
        cleanPara.end,
        /(?<=[。！？；…\!\?\;])|(?<=\.)\s+/g
      );

      for (const sRange of sentenceRanges) {
        const subRanges = splitLongRange(text, sRange.start, sRange.end, opts.maxLen || 180);
        for (const r of subRanges) {
          const sentenceText = text.slice(r.start, r.end);
          if (!sentenceText) continue;
          const rec = buildSentenceRecord(
            sentenceText,
            sliceRuns(runs, r.start, r.end),
            opts
          );
          if (rec) result.push(rec);
        }
      }
    }

    return result;
  }

  // ---------- 剩余时长与 URL 归一化 ----------

  function estimateRemainingSeconds(sentences, currentIndex, rate = 1.0, msPerUnit = 220) {
    if (!sentences || sentences.length === 0 || currentIndex >= sentences.length) return 0;
    let totalWeight = 0;
    for (let i = Math.max(0, currentIndex); i < sentences.length; i++) {
      const s = sentences[i];
      if (typeof s === 'string') {
        totalWeight += buildCharWeights(s).totalWeight;
      } else if (s && typeof s.totalWeight === 'number') {
        totalWeight += s.totalWeight;
      } else if (s && s.spokenText) {
        totalWeight += buildCharWeights(s.spokenText).totalWeight;
      }
    }
    const effectiveRate = Math.max(0.5, rate || 1.0);
    return Math.max(0, Math.round((totalWeight * msPerUnit) / effectiveRate / 1000));
  }

  function formatDuration(seconds) {
    const sec = Math.max(0, Math.round(seconds || 0));
    if (sec < 60) return `${sec}秒`;
    const mins = Math.floor(sec / 60);
    const rem = sec % 60;
    if (mins < 60) {
      return `${mins}:${String(rem).padStart(2, '0')}`;
    }
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return `${hrs}:${String(remMins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }

  function normalizePageUrl(rawUrl) {
    if (!rawUrl) return '';
    try {
      const u = new URL(rawUrl);
      // 去掉常见追踪参数与 hash，保证断点续听准确命中
      const dropPrefixes = ['utm_', 'spm', 'fbclid', 'gclid', 'ref', 'from', 'share_token'];
      for (const key of Array.from(u.searchParams.keys())) {
        if (dropPrefixes.some(p => key.toLowerCase().startsWith(p))) {
          u.searchParams.delete(key);
        }
      }
      u.hash = '';
      return u.toString();
    } catch (_) {
      return String(rawUrl).split('#')[0];
    }
  }

  const api = {
    detectSentenceLanguage,
    sanitizeForSpeech,
    mapSpokenRangeToDisplay,
    buildWordSegments,
    getCharReadingWeight,
    buildCharWeights,
    findCharIndexForWeight,
    splitDocIntoSentences,
    estimateRemainingSeconds,
    formatDuration,
    normalizePageUrl
  };

  root.TTSTextEngine = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
