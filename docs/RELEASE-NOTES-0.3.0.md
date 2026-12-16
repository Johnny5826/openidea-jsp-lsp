# v0.3.0 — OpenIDEA JSP Language Server

本版本聚焦 **JSP 页面内 JavaScript 方法的定位准确性**：支持事件属性与 `javascript:` 链接中的方法跳转，修复带 `<%=basePath%>` 的脚本路径解析、同名函数候选顺序，以及 OpenIDEA 归一化 LF 文本导致的同页内联函数跳转偏移。

## 更新内容

- **HTML 事件属性中的 JS 导航**：`onclick`、`onLoad`、`onChange` 等 `on*` 属性以及 `href="javascript:..."` 中的函数现在支持悬停与跳转定义，可定位到本页内联脚本或外部引用脚本中的声明。
- **`<%=basePath%>` 脚本路径解析**：`<script src="<%=basePath%>...">` 会剥离表达式前缀并按 web 根目录解析，同时识别 `WebRoot` / `WebContent` 等常见 Web 根目录；被引用脚本中的符号可正确解析，不再误回退到其他目录的同名函数。
- **同名全局函数按加载顺序解析**：页面后加载的 `<script>` 覆盖先加载的定义，跳转首选实际生效的定义，并返回其余候选项。
- **避免内置全局对象误跳**：`document`、`window`、`parent`、`console` 等浏览器全局名在项目脚本未定义时不再回退到全局 JS 索引中的无关变量。
- **修复同页内联函数偏移**：OpenIDEA 通过 LSP 发送的文档文本统一为 LF，而磁盘文件可能是 CRLF；位置换算改为使用已打开文档的同一份文本，本页内联函数跳转不再偏移。
- **文档链接**：带 `<%=basePath%>` 的 `<script src>` 同样可作为本地资源链接打开。
- **测试**：新增事件属性、`javascript:` 链接、表达式脚本路径、include 内函数、后加载同名脚本优先、LF/CRLF 偏移的回归测试。

## 使用方式

安装与配置方式与 v0.2.0 相同：

- OpenIDEA **Settings › Languages & Frameworks › Language Servers → Add Language Server…**：command 填 `node`（或绝对路径），arguments 填 `<解压目录>/server.js --stdio`，languages 填 `jsp`，root markers 填 `pom.xml`, `.git`。
- 或运行 `install/install.ps1`（Windows）/ `install/install.sh`（macOS/Linux）。
- 详细说明见 [README.md](../README.md) 与 [docs/DISTRIBUTION.md](DISTRIBUTION.md)。

## 兼容性

- Node.js 20+，无第三方 npm 依赖。
- 配置文件（`languages/jsp.toml`）与命令行参数保持兼容；升级后重启 OpenIDEA 即可。

## 验证

- `npm test`：语法检查、解析器单元测试（含新增回归用例）、LSP 端到端测试全部通过。
- 多页面 JSP 工程全量 `--index-check`：JSP 语法检查 0 错误。
- 实测事件属性、`href="javascript:"`、内联脚本及外部 JS 函数跳转均落到正确文件与行列。

## 已知限制

- 启发式 Java/JS 分析，不是编译器；重载、复杂泛型、lambda、匿名类可能推断不出。
- JS 对象属性（`obj.method()`）暂不推断对象类型；裸函数和 `window.method()` 支持。
- 不提供格式化、重命名、引用查找、代码操作。
- 不访问网络；只读本地项目、Maven 源码和 JDK 源码。

## 链接

- 源码与文档：https://github.com/Johnny5826/openidea-jsp-lsp
- 分发方式：[docs/DISTRIBUTION.md](DISTRIBUTION.md)

**Full Changelog**: https://github.com/Johnny5826/openidea-jsp-lsp/compare/v0.2.0...v0.3.0
