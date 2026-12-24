# adapters/

- **module**: `adapters`
- **level**: L2
- **parent**: `/CLAUDE.md`
- **members**:
  - `registry.js`: 站点适配器注册表与统一调度总线（`register` / `getActiveAdapter` / `getReadingPlan` / `extractCopyText` / `shouldShowCopyFab`）
  - `x.js`: X (x.com / twitter.com) 贴文与长文章适配器，提供主贴文识别、正文/评论分段自动暂停与 Emoji 保真正文复制
- **protocol**: [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
