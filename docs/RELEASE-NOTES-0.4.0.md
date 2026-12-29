# v0.4.0 — OpenIDEA JSP Language Server

本版本合并了两部分重要更新：**无源码 classpath 字节码索引与 `<%! ... %>` 声明块分析**（由 [@llwinty](https://github.com/llwinty) 在 [PR #1](https://github.com/Johnny5826/openidea-jsp-lsp/pull/1) 贡献），以及 **HTML `class` 属性到 CSS 类定义的导航**。

## 更新内容

### Java / classpath

- **字节码类解析**：自动索引 `WEB-INF/classes`、`WEB-INF/lib/*.jar`、Maven 仓库依赖、Eclipse `.classpath`、IntelliJ `.iml` + `.idea/libraries`、Ant `build.xml` 以及工作区 jar（有上限的兜底扫描），并支持 JDK 9+ `jmods` / JDK 8 `rt.jar`。没有源码的类也能悬停显示签名、补全和跳转。
- **Maven 仓库跟随 OpenIDEA 配置**：按 `--maven-repo` / `MAVEN_REPO` / `M2_REPO` → 项目 `.openidea/settings.toml` → `.mvn/maven.config` → 全局 OpenIDEA 设置 → `~/.m2/settings.xml` → `~/.m2/repository` 的顺序解析本地仓库。
- **`<%! ... %>` 声明块分析**：声明块内的代码现在会参与 Java 分析，`new Date()`、方法调用和字段类型都可以悬停与跳转。
- **只读类签名视图**：字节码类的定义会通过 `jspclass:` 虚拟文档打开只读签名；jar 旁存在同名 `*-sources.jar` 时优先打开真实源码。
- **新增选项**：`--classpath`、`JSPLSP_CLASSPATH`、`--jdk-home`、`--no-classpath-scan` 以及对应的 `initializationOptions`。
- **`Map.Entry` 等嵌套类**：支持通过通配符 import 解析嵌套类。

### CSS 类导航

- `<div class="bg-blue weui-header">` 中的每个字面量类名支持悬停（显示 CSS 规则片段）和 `Ctrl+B` / `Ctrl+单击` 跳转到 CSS 选择器中的 `.class` 位置。
- 样式来源覆盖当前页与 include 中的 `<style>`、`<link rel="stylesheet">` 引用的样式表和 CSS `@import` 链，路径支持相对路径、`/` 开头、`<%=basePath%>`、`${pageContext.request.contextPath}` 及查询参数。
- 页面样式表中找不到时回退到全工程 CSS/SCSS/LESS 索引；CSS 文件变化后缓存自动失效。
- 解析到外部样式表的类名会生成文档链接；内联 `<style>` 使用转到定义定位到规则。

### 其他

- README / README.en 补充 classpath、Maven 仓库和 CSS 类导航说明。
- 测试覆盖 classpath 字节码解析、构建/IDE 元数据发现、Maven 仓库优先级、CSS 类导航、LSP 端到端流程；测试会清理 runner 预置的 Maven 环境变量，保证 Windows/Linux CI 一致。

## 使用方式

安装与配置方式与 v0.3.0 相同：

- OpenIDEA **Settings › Languages & Frameworks › Language Servers → Add Language Server…**：command 填 `node`（或绝对路径），arguments 填 `<解压目录>/server.js --stdio`，languages 填 `jsp`，root markers 填 `pom.xml`, `.git`。
- 或运行 `install/install.ps1`（Windows）/ `install/install.sh`（macOS/Linux）。
- 详细说明见 [README.md](../README.md) 与 [docs/DISTRIBUTION.md](DISTRIBUTION.md)。

## 兼容性

- Node.js 20+，无第三方 npm 依赖。
- 配置文件（`languages/jsp.toml`）与命令行参数保持兼容；升级后重启 OpenIDEA 即可。
- Gradle 依赖暂不自动解析，可用 `--classpath` 指定。

## 验证

- `npm test`：语法检查、解析器测试、CSS 测试、LSP 端到端测试、classpath 测试全部通过。
- GitHub Actions：Ubuntu / Windows × Node 20 / 22 四个任务全部通过。

## 已知限制

- 启发式 Java/JS 分析，不是编译器；重载、复杂泛型、lambda、匿名类可能推断不出。
- CSS 类导航只覆盖本地样式表中的字面量类选择器，不解析运行时拼接出来的类名或 JS 动态添加的类名。
- 不提供格式化、重命名、引用查找、代码操作。
- 不访问网络；只读本地项目、Maven 仓库、JDK 类/源码，缓存写在本地。

## 链接

- 源码与文档：https://github.com/Johnny5826/openidea-jsp-lsp
- 分发方式：[docs/DISTRIBUTION.md](DISTRIBUTION.md)
- 贡献：[PR #1 — resolve classpath bytecode classes and analyze `<%! %>` declaration blocks](https://github.com/Johnny5826/openidea-jsp-lsp/pull/1)

**Full Changelog**: https://github.com/Johnny5826/openidea-jsp-lsp/compare/v0.3.0...v0.4.0
