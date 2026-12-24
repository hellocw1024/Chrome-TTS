# Chrome-TTS (网页朗读助手)

- **project**: Chrome-TTS MV3 零构建网页朗读扩展（v2.0.0）
- **stack**: Vanilla JavaScript (ES2020+), Chrome Extension Manifest V3, Shadow DOM, Web Speech API, Chrome TTS / Offscreen / Side Panel API
- **directory**:
  - `manifest.json`: MV3 权限、快捷键、侧边栏与内容脚本加载拓扑
  - `background.js`: 全局会话状态、多标签互斥、微软 Azure / OpenAI 兼容云端语音预加载队列、后台播客队列与一级右键菜单
  - `offscreen.html` / `offscreen.js`: 离屏 `<audio>` 播放执行器
  - `lib/`: 跨上下文共享的配置 Schema 与零依赖纯文本引擎（见 `lib/CLAUDE.md`）
  - `content/`: 页面 DOM 工具、正文提取、只读高亮层与 Shadow DOM 交互 UI（见 `content/CLAUDE.md`）
  - `adapters/`: 可插拔站点适配器总线与站点实现（见 `adapters/CLAUDE.md`）
  - `content.js` / `content.css`: 页面朗读薄编排器与宿主只读高亮样式
  - `popup.html` / `popup.css` / `popup.js`: 快捷弹窗与引擎/清洗偏好配置
  - `sidepanel.html` / `sidepanel.css` / `sidepanel.js`: 侧边栏实时文稿与跨页播客队列
  - `tests/`: Node 单测/契约门禁与 Playwright Chrome E2E 回归测试
- **config**: 零构建架构，修改后在 `chrome://extensions/` 直接刷新；运行 `node tests/run-unit-tests.js` 执行本地回归门禁。
