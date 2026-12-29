# OpenIDEA JSP Language Server

给 OpenIDEA 的 `.jsp` / `.jspf` / `.tag` / `.tagx` 文件补上语言服务：**悬停看详情、Ctrl+B/Ctrl+单击跳转、补全、签名帮助、诊断、大纲、文档链接、折叠**，包括 HTML `class` 属性到 CSS 类定义的跳转。

本目录同时是安装包和源码目录。语言服务器用 Node.js 编写，**不依赖任何 npm 包**，通过 LSP stdio 与 OpenIDEA 通信。

[English README](README.en.md) · 给别人使用请看 [docs/DISTRIBUTION.md](docs/DISTRIBUTION.md)：推荐用 OpenIDEA **Settings › Languages & Frameworks › Language Servers → Add Language Server…**，只需填 command / languages / root markers，不需要改配置文件。

## 快速开始

本机验证环境（2026-12-12）：

- 服务器：`%LOCALAPPDATA%\OpenIDEA-JSP-LSP\server\`
- 用户语言定义：`%APPDATA%\ai.l0ng.openidea\languages\jsp.toml`
- 缓存：`%LOCALAPPDATA%\OpenIDEA-JSP-LSP\cache`
- 日志：`%LOCALAPPDATA%\OpenIDEA-JSP-LSP\jsp-lsp.log`

**请完全退出 OpenIDEA 再重新启动**（不是只关闭项目窗口）。语言定义只在启动时读取一次。重新打开项目后，首次索引约 3–8 秒。

验证：

1. 打开任意 `.jsp` 文件（例如 `src/main/webapp/WEB-INF/views/example.jsp`）。
2. 把鼠标停在 `${account.name}` 的 `name` 上，应看到 `Account.getName()` 的签名与 Javadoc。
3. 光标放在 `name` 上按 `Ctrl+B`（或 Ctrl+单击），应跳到 `Account.java` 的字段或 getter。
4. 在 `${account.` 后面按补全，应列出该类型的属性。

如果没有任何反应，先看 [排错](#排错)。

## 为什么是“用户语言定义”而不是 `.oiplugin`

OpenIDEA 的插件规范规定：**插件不能覆盖内置语言定义**（id、扩展名、文件名都以内置/用户定义为准）。内置 `jsp` 已经占用了 `jsp`、`jspx`、`jspf`、`tag` 等扩展名，所以普通 `.oiplugin` 里再写一个 `id = "jsp"` 的定义会被直接跳过，无法把外部 LSP 挂到内置 JSP 上。

OpenIDEA 官方支持的做法是：在配置目录的 `languages/` 放一个**同 id 的用户语言定义**，整体替换内置定义。本安装脚本就是生成这个文件，并把内置 JSP 的字段原样复制过来，只额外增加 `[[language-servers]]`。

参考：OpenIDEA 文档 “Language features” / “Add a language” 的外部语言服务器模型。

## 功能

### Java / EL 跳转与悬停

- JSP 脚本 `<% ... %>`、表达式 `<%= ... %>`、声明 `<%! ... %>` 中的 Java 标识符、方法调用、字段、`new`、类型。
- EL `${...}` / `#{...}` 中的根变量、属性链、方法调用、`fn:` 函数、`c:forEach` 变量。
- 属性按 JavaBean 规则解析：`${account.name}` → `getName()` 或字段 `name`。
- **Lombok**：识别 `@Data` / `@Value` / `@Getter` / `@Setter`，在源码没有 getter/setter 时合成补全/悬停/跳转项；定义落到字段。
- **模型属性**：扫描 Java 源码中的 `model.addAttribute`、`request/session/application.setAttribute`、`mv.addObject`、`map.put`、`@ModelAttribute`、`@SessionAttributes`，建立“属性名 → 类型”的全局索引。例如 `${account.name}`、`${order.total}`、`${form.title}`。
- **类型推断**：局部变量声明、方法参数、`new Foo()`、方法返回值、泛型 `List<Foo>` / `Map<String,Foo>`、三元表达式、强制转换。
- **外部类**：自动索引本地 Maven 仓库里的 `*-sources.jar` 和 JDK `src.zip`；悬停 servlet/JSTL/Spring 方法时显示真实签名和 Javadoc，跳转时把源码解压到缓存后打开。
- **classpath 字节码类（无源码）**：按以下顺序自动发现类（同 FQN 先到先得，均解析 `.class` 字节码的泛型签名、继承/实现、隐式对象 `request`/`response`/`session` 等）：显式 classpath（`--classpath`、环境变量 `JSPLSP_CLASSPATH`、`initializationOptions.classpath`）→ Web 根 `WEB-INF/classes` 与 `WEB-INF/lib/*.jar` → 构建/IDE 元数据（`pom.xml` 依赖 + Maven 本地仓库、Eclipse `.classpath`、IntelliJ `.iml` + `.idea/libraries`、Ant `build.xml` 的 `fileset`/`pathelement`/`javac destdir`）→ 工作区 `*.jar` 兜底扫描（有上限，可 `--no-classpath-scan` 关闭）→ JDK（9+ `jmods`，8 `rt.jar`）。悬停显示签名，跳转打开 `Name.class` 只读签名视图；jar 旁有同名 `*-sources.jar` 时优先打开真实源码。
- **Map 键**：`${map.key}`、`${requestScope.account}`、`${param.id}` 悬停显示 Map 键和值类型；跳转列出 Java 中同名字符串字面量的位置。

### JSP / 标签库

- `<%@ include file="..." %>`、`<jsp:include page="...">`、`<jsp:forward page="...">` → 打开目标文件；`Document Link` 可直接点击。
- `<%@ taglib prefix="c" uri="..." %>`、`tagdir="/WEB-INF/tags"`：标签悬停显示说明，tagdir 标签跳转到 `.tag` 文件。
- JSTL `c` / `fmt` / `jsp` 标签和属性的中文说明；`fn:` 函数显示签名与说明。
- `<jsp:useBean class="...">` → 悬停/跳转 Java 类。
- `c:forEach items="${list}" var="item"` → 推断 `item` 的元素类型，循环体内 `${item.xxx}` 可解析。
- 静态 include 的 import、taglib、脚本变量会合并进当前页；`<%=basePath%>` 这类被包含文件里的变量也能悬停/跳转回 `inc.jsp`。

### JavaScript（JSP `<script>`）

- 内联 `<script>` 和 `<script src="...">` 引入的 JS 文件都会索引函数、变量、类；`onclick`/`onLoad` 等 `on*` 事件属性和 `href="javascript:..."` 中的方法也可悬停/跳转。
- `calculateTotal()`、`showDialog()` 等函数可悬停看签名/JSDoc、Ctrl+B 跳到定义（例如 `app.js:42`）。
- `<script src="<%=basePath%>...">` 等带表达式前缀的路径会按 web 根目录（含 legacy `WebRoot`）解析；同名全局函数按脚本加载顺序取后加载的定义。
- 支持 `function name(...)`、`var/let/const name = function(...)`、箭头函数、`class`。
- 对未被当前 JSP 直接引入的 JS 文件，回退到全工程 JS 函数索引（后台建立，约 1–2 秒）。
- 属性访问（`obj.method()`）暂不做对象类型推断；`window.method()` 可按全局函数解析。

### HTML `class` 属性 → CSS 类

- `<div class="bg-blue weui-header">` 中每个字面量 class 名都支持悬停（显示对应 CSS 规则片段）和 `Ctrl+B` / `Ctrl+单击` 跳转，直接定位到 CSS 选择器中的类名位置。
- CSS 来源：当前页和 include 文件中的 `<style>` 块、`<link rel="stylesheet" href="...">` 引用的样式表，以及 CSS 中的 `@import` 链。
- 样式表路径支持相对路径、`/` 开头路径、`<%=basePath%>` 和 `${pageContext.request.contextPath}` 前缀。
- 当前页样式表中找不到时，回退到全工程 `.css` / `.scss` / `.less` 样式表索引（跳过 `target`、`node_modules` 等构建目录）。
- 含 EL/JSP 表达式的动态类名（如 `class="${active}"`、`class="btn ${on}"` 中的 `${on}`）不解析；同一属性中相邻的字面量类名仍可跳转。

### 补全与签名

- EL：根变量、模型属性、JSTL 函数、`c:forEach` 变量、`fn:` 函数、`.` 后的属性/方法。
- Java 脚本：局部变量、隐式对象、页面字段/方法、项目类名、`.` 后的字段/方法/Map 方法。
- JavaScript：内联/引用 JS 的函数、变量、类；`name(` 触发 JS 函数签名帮助。
- JSP 指令：`page` / `include` / `taglib` 等；`import="..."` 补全项目类；`include file="..."` 补全同目录 JSP。
- 标签：`<c:` / `<fmt:` / `<jsp:` 标签名；标签属性名；`jsp:useBean class="..."` 补全 Java 类；`jsp:include page="..."` 补全 JSP 文件。
- `(` / `,` 触发方法签名帮助，参数列表和 Javadoc 来自源码索引。

### 诊断 / 大纲 / 链接 / 折叠

- 未闭合的 `<%`、`<%=`、`<%!`、`${`、`<%--`。
- 找不到的静态 include 目标。
- 未声明的标签库前缀（Info 级别，不会污染错误）。
- 文档大纲：include、taglib、import、`<%!` 方法/字段、form/table/section/iframe、标题、script/link。
- 文档链接：include、jsp:include/forward、page import、本地 script/link 资源。
- HTML `class` 属性中的 CSS 类名：解析到外部样式表时提供可点击的文档链接；内联 `<style>` 使用转到定义定位到规则。
- 折叠：JSP 注释/脚本/指令、成对标签、多行 EL。

## 安装

最省事（所有平台）：在 OpenIDEA **Settings › Languages & Frameworks › Language Servers → Add Language Server…** 填 command / arguments / languages=`jsp` / root markers=`pom.xml,.git`，不需要改 `jsp.toml`。详见 [docs/DISTRIBUTION.md](docs/DISTRIBUTION.md)。

也可以用自动脚本：

```powershell
# Windows
cd <path-to-openidea-jsp-lsp>
pwsh -NoProfile -ExecutionPolicy Bypass -File .\install\install.ps1 `
  -MavenRepo "<maven-repository>" `
  -JdkSrc "<jdk>\src.zip"
```

```bash
# macOS / Linux
cd ~/Tools/openidea-jsp-lsp
bash ./install/install.sh
```

安装脚本会：

1. 检查 Node.js 20+，使用 `node` 的绝对路径（Windows 默认 `node.exe`）。
2. 把 `server.js` 和 `lib/` 复制到稳定目录（Windows：`%LOCALAPPDATA%\OpenIDEA-JSP-LSP\server`；macOS/Linux：`${XDG_DATA_HOME:-~/.local/share}/OpenIDEA-JSP-LSP/server`）。
3. 备份已有的 `languages/jsp.toml` 到安装目录下的 `backup\...`（可用 `-BackupRoot` / `BACKUP_ROOT` 改位置）。
4. 生成用户语言定义 `languages/jsp.toml`（内置 JSP 定义 + 外部服务器）。
5. 写入 `install-info.json`，打印日志路径。

参数：

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `-Source` | `..` | 服务器源码目录（项目根目录） |
| `-TargetDir` | `%LOCALAPPDATA%\OpenIDEA-JSP-LSP\server` | 服务器安装目录 |
| `-OpenIDEAConfig` | `%APPDATA%\ai.l0ng.openidea` | OpenIDEA 配置目录 |
| `-MavenRepo` | `~\.m2\repository` | 外部源码索引 |
| `-JdkSrc` | `%JAVA_HOME%\src.zip` | JDK 源码 |
| `-CacheDir` | `%LOCALAPPDATA%\OpenIDEA-JSP-LSP\cache` | 解压出来的外部源码缓存 |
| `-NodePath` | 自动检测 | `node.exe` 完整路径 |
| `-NoBackup` | 关闭 | 不备份已有的 `jsp.toml` |

也可以用 `OPENIDEA_CONFIG_DIR` 指向自定义配置目录。

## 配置

语言定义文件示例：

```toml
id = "jsp"
name = "JSP"
extensions = ["jsp", "jspx", "jspf", "jsph", "tag", "tagf", "tagx"]
block-comment = ["<%--", "--%>"]
indent = { tab-size = 2, insert-spaces = true }
ui-mode = "JSP"

[[language-servers]]
name = "openidea-jsp-lsp"
command = "node"
args = [".../server.js", "--stdio", "--cache", "...", "--log-file", "...", "--log-level", "info", "--maven-repo", "...", "--jdk-src", "..."]
root-markers = ["pom.xml", ".git"]
install-hint = "Install Node.js 20+ and openidea-jsp-lsp, or run install.ps1 again."
```

修改 `jsp.toml` 后必须重启 OpenIDEA。也可以在 **Settings → Languages & Frameworks → Language Servers** 里改这个服务器的可执行文件、参数、初始化参数。

### classpath 与 Maven 仓库

classpath 自动发现见上文“功能”，无需配置即可覆盖 exploded webapp（`WEB-INF/lib`、`WEB-INF/classes`）、Maven（`pom.xml` + 本地仓库）、Eclipse/IntelliJ/Ant 工程。相关选项（均可省略，走自动发现）：

| 选项 / 环境变量 | 说明 |
| --- | --- |
| `--classpath <dirs>` / `JSPLSP_CLASSPATH` | 额外 classpath：jar 或 class 目录，用系统路径分隔符分隔（Linux/macOS `:`，Windows `;`） |
| `--maven-repo <dir>` / `MAVEN_REPO` / `M2_REPO` | 强制指定 Maven 本地仓库 |
| `--jdk-home <dir>` | 指定 JDK 目录（读取 `jmods/` 或 `jre/lib/rt.jar`） |
| `--jdk-src <zip>` / `JDK_SRC` | 指定 JDK `src.zip`（优先于字节码签名） |
| `--no-classpath-scan` | 关闭工作区 `*.jar` 兜底扫描（`initializationOptions.scanWorkspace: false` 等效） |

Maven 本地仓库按以下顺序动态解析，**跟随 OpenIDEA 当前项目的 Maven 配置**：

1. `--maven-repo` / `MAVEN_REPO` / `M2_REPO` / `initializationOptions.mavenRepo`
2. 项目 `<root>/.openidea/settings.toml` 的 `[languages.java.maven]`：`localRepository`，或 `userSettings` 指向的 settings.xml 里的 `<localRepository>`，或 `home/conf/settings.xml`
3. 项目 `<root>/.mvn/maven.config` 的 `-Dmaven.repo.local=` 或 `-s <settings.xml>`（读其 `<localRepository>`）
4. 全局 OpenIDEA 设置的同名配置：服务端 `~/.openidea/config/settings.toml`（或 `$OPENIDEA_SERVER_HOME/config/settings.toml`），桌面端 `~/.config/ai.l0ng.openidea/settings.toml` / `%APPDATA%\ai.l0ng.openidea\settings.toml`，或 `$OPENIDEA_CONFIG_DIR/settings.toml`
5. `~/.m2/settings.xml` 的 `<localRepository>`
6. 默认 `~/.m2/repository`

`pom.xml` 的直接依赖和传递依赖（深度 ≤ 2，从依赖的 `.pom` 读取）都会从该仓库索引；Gradle 依赖暂不自动解析，可用 `--classpath` 指定。

## 自检命令

```bash
# 版本
node server.js --version

# 语法 + 解析器单元测试
npm test

# 全量索引自检：Java/JSP 解析数、模型属性数、语法错误数
node server.js --index-check /path/to/project \
  --maven-repo /path/to/maven-repository \
  --jdk-src /path/to/JDK/src.zip

# LSP 端到端测试（启动服务器、打开 JSP、验证 hover/definition/completion/symbols/diagnostics）
node tests/lsp-client.js /path/to/project path/to/file.jsp
```

参考耗时：中小型项目的首次索引通常在数秒内完成（含 Maven/JDK 源码扫描）；大项目会随文件数增加。语法检查只报告 JSP 结构问题，不替代 JSP 容器编译。

## 排错

1. **重启后仍然没有 hover**
   - 确认 `%APPDATA%\ai.l0ng.openidea\languages\jsp.toml` 存在，且 `id = "jsp"`。
   - 确认 `command` 指向真实存在的 `node.exe`，`args[0]` 指向真实存在的 `server.js`。
   - 完全退出 OpenIDEA（任务管理器确认没有 `openidea.exe`）再启动；语言定义只读一次。
   - 如果报 `Cannot find module ...\tools\openidea-jsp-lsp\server.js`：不要装在 `%APPDATA%\ai.l0ng.openidea\tools`，OpenIDEA 启动时会把它迁移到本地数据目录，旧路径就失效了；用新版 `install.ps1` 装到 `%LOCALAPPDATA%\OpenIDEA-JSP-LSP\server`。
2. **看日志**
   - `%LOCALAPPDATA%\OpenIDEA-JSP-LSP\jsp-lsp.log`
   - 正常启动会有 `initialize`、`indexing <N> java files`、`workspace ready`。
   - 如果日志没有新内容，说明 IDE 没有启动该服务器：检查 `jsp.toml` 是否被解析、Node 路径、OpenIDEA 日志（`%LOCALAPPDATA%\ai.l0ng.openidea\logs`）。
3. **首次索引慢**
   - 首次会扫描 Maven 仓库里的 `*-sources.jar`，约 1–2 秒；之后只读缓存。
   - 大项目首次打开 JSP 时分析包含文件，可能需要几百毫秒。
4. **某个变量解析不出来**
   - 它可能来自 AJAX/JSON，而不是服务端模型属性；本工具只能看到 Java 源码里的 `addAttribute` / `setAttribute` / `map.put`。
   - 原始类型 `List`（没有泛型）无法推断元素类型，会显示 `?` 或 Map 键；给方法加上 `List<Foo>` 即可。
   - Lombok 的自定义 `@Accessors(fluent = true)`、`@Builder` 暂未合成。
5. **外部源码跳到缓存文件**
   - 这是正常的：Maven/JDK 源码从 `*-sources.jar` / `src.zip` 解压到 `%LOCALAPPDATA%\OpenIDEA-JSP-LSP\cache`，只读打开，不会修改原工程。

## 卸载

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\install\uninstall.ps1
# 同时删除服务器和缓存：
pwsh -NoProfile -ExecutionPolicy Bypass -File .\install\uninstall.ps1 -RemoveServer -RemoveCache
```

卸载会删除 `languages\jsp.toml`，如果安装时备份过原文件会恢复。重启 OpenIDEA 生效。

## 已知限制

- 不做 Java 编译器的完整语义分析：泛型推断、重载选择、lambda、匿名类、复杂流式调用是启发式的；同名属性可能取到多个候选中的第一个（悬停会展示候选来源）。
- `map.put` 建立的属性是全局的，不区分具体 JSP；不同控制器使用同名属性但不同类型时，按“普通 Bean 优先于 Map、出现次数”排序。
- EL 函数只内置 JSTL `fn:`；自定义 TLD 函数未加载（标签本身可通过 tagdir 解析）。
- 不提供格式化、重命名、引用查找、代码操作；这些需要更深层的 Java 语义。
- 不访问网络，不上传源码；只读本地项目、Maven 仓库、JDK `src.zip`，缓存写在本地。
- CSS 类导航是静态分析：只覆盖本地样式表中的字面量类选择器，不解析运行时拼接出来的类名或 JS 动态添加的类名。

## 目录结构

```
openidea-jsp-lsp/
  README.md                 本文件
  docs/
    RELEASE-NOTES-0.4.0.md  本版本发行说明
    RELEASE-NOTES-0.3.0.md  历史版本发行说明
    RELEASE-NOTES-0.2.0.md  历史版本发行说明
    DISTRIBUTION.md         分发方式与让别人使用的方案
  server.js                 LSP 入口（stdio）
  package.json
  lib/
    lsp.js                  JSON-RPC/LSP 帧
    workspace.js            工作区与文档缓存
    project-index.js        Java 全量索引 + 模型属性 + 字符串字面量
    java.js                 Java 词法/声明解析
    java-index.js           类/方法/字段索引、Lombok、泛型替换
    java-expr.js            Java 表达式解析与类型推断
    java-analyze.js         局部变量/环境/语句分析
    jsp.js                  JSP 词法解析（指令/脚本/EL/标签）
    jsp-analyze.js          include 合并、page 声明、EL 环境、JSP↔JS 符号
    el.js                   EL 解析器
    el-resolve.js           EL 类型解析（模型属性/Map/作用域）
    css.js                  HTML class 属性 → CSS 类解析与工程样式表索引
    js.js                   JSP 内联脚本/JS 文件函数解析
    js-index.js             JS 文件索引与全工程回退
    features.js             hover/definition/completion/...
    external.js             Maven/JDK 源码索引与解压
    maven.js                Maven 本地仓库动态解析（OpenIDEA 项目设置 → settings.xml → ~/.m2）与 pom 依赖
    classfile.js            .class 字节码解析（常量池/描述符/泛型签名/继承）
    classpath.js            classpath 自动发现（WEB-INF、pom/.classpath/.iml/build.xml、工作区 jar 扫描、JDK jmods/rt.jar）与签名文档
    zip.js                  ZIP 读取（无第三方库）
    jstl.js                 JSTL 标签/属性/函数文档
    text.js / logger.js     位置换算与日志
  tests/
    lsp-client.js           端到端 LSP 测试
    parser-test.js          解析器单元测试
    css-test.js             CSS 类导航测试
    classpath-test.js       classpath 字节码与 Maven 仓库测试
  install/
    install.ps1             安装/更新（Windows）
    uninstall.ps1           卸载/恢复（Windows）
    install.sh              安装/更新（macOS/Linux）
    uninstall.sh            卸载/恢复（macOS/Linux）
```
