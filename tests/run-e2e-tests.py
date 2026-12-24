#!/usr/bin/env python3
"""Chrome-TTS consolidated Playwright E2E regression suite (modular V2.0 + X adapter)."""

import json
import os
import sys
from playwright.sync_api import sync_playwright

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))

def read_file(rel):
    with open(os.path.join(ROOT, rel), "r", encoding="utf-8") as f:
        return f.read()

MANIFEST = json.loads(read_file("manifest.json"))
CONTENT_SCRIPTS = [read_file(p) for p in MANIFEST["content_scripts"][0]["js"]]
CONTENT_CSS = read_file("content.css")

MOCK_JS = """
window.__msgListeners = [];
window.__storageStore = {};
window.__lastUtterance = null;
window.__sessionCounter = 0;
window.__copiedText = '';

Object.defineProperty(navigator, 'clipboard', {
  configurable: true,
  value: { async writeText(text) { window.__copiedText = text; } }
});

window.chrome = {
  runtime: {
    lastError: null,
    onMessage: { addListener(fn) { window.__msgListeners.push(fn); } },
    sendMessage(msg, cb) {
      let resp = { ok: true };
      if (msg && msg.type === 'TAB_SESSION_START') {
        window.__sessionCounter++;
        resp = { ok: true, sessionId: window.__sessionCounter };
      } else if (msg && msg.type === 'BG_UPDATE_SETTINGS') {
        const cur = window.__storageStore.tts_settings_v2 || {};
        const next = Object.assign({}, cur, msg.patch || {});
        window.__storageStore.tts_settings_v2 = next;
        resp = { ok: true, settings: next };
      }
      if (typeof cb === 'function') setTimeout(() => cb(resp), 0);
      return Promise.resolve(resp);
    }
  },
  storage: {
    local: {
      async get(keys) {
        const out = {};
        for (const k of (Array.isArray(keys) ? keys : [keys])) {
          if (k in window.__storageStore) out[k] = window.__storageStore[k];
        }
        return out;
      },
      async set(obj) { Object.assign(window.__storageStore, obj); }
    }
  }
};

window.__sendToContent = (msg) => new Promise((resolve) => {
  for (const fn of window.__msgListeners) fn(msg, {}, resolve);
});

class MockUtterance {
  constructor(text) {
    this.text = text;
    this.voice = null;
    this.lang = '';
    this.rate = 1.0;
    this.pitch = 1.0;
    this.onstart = null;
    this.onboundary = null;
    this.onend = null;
    this.onerror = null;
  }
}
window.SpeechSynthesisUtterance = MockUtterance;

Object.defineProperty(window, 'speechSynthesis', {
  configurable: true,
  value: {
    getVoices() {
      return [
        { name: 'Tingting (Enhanced)', lang: 'zh-CN' },
        { name: 'Samantha (Enhanced)', lang: 'en-US' }
      ];
    },
    speak(u) { window.__lastUtterance = u; },
    cancel() { window.__cancelCount = (window.__cancelCount || 0) + 1; window.__lastUtterance = null; },
    pause() {},
    resume() {}
  }
});
"""

ARTICLE_HTML = """<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="UTF-8"><title>通用文章回归测试</title></head>
<body style="font-size:18px;line-height:1.9;padding:40px;max-width:760px;background:#fff;color:#111;">
  <h1 class="title">模块化网页朗读回归测试</h1>
  <article>
    <p id="p1">请参考 https://github.com/example/repo [1]，总共 1,440 次视觉判断全部完成。</p>
    <p id="p2">This is a pure English sentence for automatic language switching.</p>
    <pre><code class="language-python">print("skip raw code")</code></pre>
  </article>
</body>
</html>
"""

X_HTML = """<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="UTF-8"><title>X 贴文回归测试</title></head>
<body style="font-size:17px;line-height:1.7;padding:24px;max-width:680px;background:#fff;color:#111;">
  <div data-testid="primaryColumn">
    <article data-testid="tweet" id="focal">
      <div data-testid="User-Name">Author @author</div>
      <div data-testid="tweetText">
        <span>模块化重构完成</span><img alt="🚀" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" style="width:16px;height:16px;" /><span>。</span><br>
        <span>正文读完后必须自动暂停。</span>
      </div>
      <div role="link"><div data-testid="tweetText">引用贴文不混入正文复制。</div></div>
      <a href="/author/status/19000999"><time>10:00 AM</time></a>
    </article>
    <article data-testid="tweet" id="reply1">
      <div data-testid="tweetText">第一条评论：确认后才会继续读这里。</div>
    </article>
  </div>
</body>
</html>
"""

def inject_modular_content(page, force_x=False):
    page.add_style_tag(content=CONTENT_CSS)
    page.add_script_tag(content=("window.__ttsForceXMode = true;\n" if force_x else "") + MOCK_JS)
    for src in CONTENT_SCRIPTS:
        page.add_script_tag(content=src)

def launch_browser(p):
    chrome_mac = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    if os.path.exists(chrome_mac):
        return p.chromium.launch(headless=True, executable_path=chrome_mac)
    return p.chromium.launch(headless=True)

def main():
    with sync_playwright() as p:
        browser = launch_browser(p)
        context = browser.new_context(viewport={"width": 1080, "height": 720})
        errors = []

        # 1. Generic article: sanitizer, auto language switch, code block announce, bidirectional rate slider-only, no cursor pin
        page = context.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.set_content(ARTICLE_HTML)
        inject_modular_content(page, force_x=False)

        assert page.evaluate("() => window.__sendToContent({ type: 'READ_PAGE' })")["ok"]
        page.keyboard.press("ArrowRight")
        page.wait_for_timeout(50)
        u1 = page.evaluate("() => window.__lastUtterance.text")
        assert "https://" not in u1 and "[1]" not in u1 and "1,440" in u1
        assert page.evaluate("() => !document.getElementById('__tts_reader_cursor')")

        # Bidirectional rate + slider-only popover (0 preset buttons)
        page.keyboard.press("]")
        assert page.evaluate("() => document.getElementById('__tts_reader_ui_host').shadowRoot.querySelector('[data-role=\"rate\"]').textContent") == "1.25x"
        page.keyboard.press("[")
        assert page.evaluate("() => document.getElementById('__tts_reader_ui_host').shadowRoot.querySelector('[data-role=\"rate\"]').textContent") == "1.0x"
        page.evaluate("() => document.getElementById('__tts_reader_ui_host').shadowRoot.querySelector('[data-role=\"rate\"]').click()")
        assert page.evaluate("() => document.getElementById('__tts_reader_ui_host').shadowRoot.querySelectorAll('.rate-preset-btn').length") == 0

        # English switch + code block announce
        page.keyboard.press("ArrowRight")
        assert page.evaluate("() => window.__lastUtterance.voice.name") == "Samantha (Enhanced)"
        page.keyboard.press("ArrowRight")
        assert "Python 代码，已跳过" in page.evaluate("() => window.__lastUtterance.text")
        page.keyboard.press("Escape")  # closes popover
        page.keyboard.press("Escape")  # stops playback
        print("  [PASS] Generic article modular E2E")

        # 2. X adapter: quick copy FAB (with emoji) + auto-pause after post body + confirm continue into reply
        xpage = context.new_page()
        xpage.on("pageerror", lambda e: errors.append(str(e)))
        xpage.route("https://x.com/author/status/19000999", lambda r: r.fulfill(status=200, content_type="text/html; charset=utf-8", body=X_HTML))
        xpage.goto("https://x.com/author/status/19000999")
        inject_modular_content(xpage, force_x=True)
        xpage.wait_for_timeout(100)

        xpage.evaluate("() => document.getElementById('__tts_reader_ui_host').shadowRoot.querySelector('.x-copy-fab').click()")
        xpage.wait_for_timeout(60)
        copied = xpage.evaluate("() => window.__copiedText")
        assert "模块化重构完成🚀。" in copied and "正文读完后必须自动暂停。" in copied
        assert "引用贴文" not in copied and "第一条评论" not in copied

        assert xpage.evaluate("() => window.__sendToContent({ type: 'READ_PAGE' })")["ok"]
        xpage.evaluate("() => window.__lastUtterance.onend()")
        xpage.evaluate("() => window.__lastUtterance.onend()")
        xpage.wait_for_timeout(60)
        assert xpage.evaluate("() => window.__lastUtterance === null")
        assert xpage.evaluate("() => !document.getElementById('__tts_reader_ui_host').shadowRoot.querySelector('[data-role=\"confirm-bar\"]').hidden")
        xpage.evaluate("() => document.getElementById('__tts_reader_ui_host').shadowRoot.querySelector('[data-role=\"confirm-continue\"]').click()")
        xpage.wait_for_timeout(60)
        assert "第一条评论" in xpage.evaluate("() => window.__lastUtterance.text")
        print("  [PASS] X adapter auto-pause & quick-copy modular E2E")

        # 3. Idle-tab beforeunload isolation: refreshing/unloading an idle tab MUST NOT call speechSynthesis.cancel()
        idle_page = context.new_page()
        idle_page.on("pageerror", lambda e: errors.append(str(e)))
        idle_page.set_content(ARTICLE_HTML)
        inject_modular_content(idle_page, force_x=False)
        idle_page.wait_for_timeout(40)
        cancel_count_after_idle_unload = idle_page.evaluate("""() => {
            window.__cancelCount = 0;
            window.dispatchEvent(new Event('beforeunload'));
            return window.__cancelCount;
        }""")
        assert cancel_count_after_idle_unload == 0, f"Idle tab beforeunload called speechSynthesis.cancel() {cancel_count_after_idle_unload} times!"

        # Active tab beforeunload MUST cancel speechSynthesis cleanly
        active_cancel_count = xpage.evaluate("""() => {
            window.__cancelCount = 0;
            window.dispatchEvent(new Event('beforeunload'));
            return window.__cancelCount;
        }""")
        assert active_cancel_count >= 1, "Active reading tab beforeunload must cancel its own speechSynthesis!"
        print("  [PASS] Cross-tab idle beforeunload isolation E2E")

        assert len(errors) == 0, f"Uncaught page errors: {errors}"
        browser.close()
        print("ALL MODULAR E2E TESTS PASSED!")

if __name__ == "__main__":
    main()
