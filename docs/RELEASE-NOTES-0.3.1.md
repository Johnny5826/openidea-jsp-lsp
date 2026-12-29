# v0.3.1 — OpenIDEA JSP Language Server

本版本修复 **JSP 页面中 HTML `class` 属性无法点击跳转** 的问题，并新增 CSS 类导航。

## 更新内容

- **`class="..."` 支持悬停与跳转**：`<div class="bg-blue weui-header">` 中的每个字面量类名都可以悬停查看对应 CSS 规则，使用 `Ctrl+B` / `Ctrl+单击` / “转到声明”直接定位到 CSS 选择器中的 `.class` 位置。
- **CSS 来源**：当前页及 include 文件中的 `<style>` 块、`<link rel="stylesheet" href="...">` 引用的样式表，以及 CSS `@import` 链。
- **路径解析**：样式表路径支持相对路径、`/` 开头路径、`<%=basePath%>`、`${pageContext.request.contextPath}` 前缀和查询参数（如 `site.css?v=1`）。
- **工程级回退**：当前页样式表中找不到类名时，会在全工程 `.css` / `.scss` / `.less` 文件索引中查找，跳过 `target`、`node_modules` 等构建目录。
- **文档链接**：解析到外部样式表的 class 名会生成可点击的 Document Link；内联 `<style>` 通过转到定义定位到规则。
- **缓存与失效**：样式表解析结果和工程级类索引会缓存；CSS 文件变化时自动失效（文件监听和 `workspace/didChangeWatchedFiles` 均已接入）。
- **测试**：新增 CSS 解析器单元测试、JSP 集成测试（内联样式、include、`${pageContext.request.contextPath}`、多 class、`@import`、工程级回退、悬停、文档链接）以及 LSP 端到端回归测试。

## 已知限制

- 只解析字面量类名；由 EL/JSP 表达式或 JavaScript 运行时拼接、添加的类名不解析。
- CSS 解析器是面向类选择器的轻量实现，不提供完整的 CSS 语义分析或补全。

## 使用方式

与 v0.3.0 相同，升级后重启 OpenIDEA（或在语言服务微件中重启 `openidea-jsp-lsp`）即可。

## 验证

- `npm test`：语法检查、解析器/CSS 测试、LSP 端到端测试全部通过。
- 实测 `WebRoot` 结构工程：`bg-blue` → `weui2.css:189`、`weui-header` → `weui2.css:387`、`weui_icon_warn` → `weui.css`，`documentLinks` 正常生成。
