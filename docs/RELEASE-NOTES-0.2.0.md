# v0.2.0 — OpenIDEA JSP Language Server

首个公开发行版：给 OpenIDEA 的 `.jsp` / `.jspf` / `.tag` / `.tagx` 提供外部语言服务器，覆盖 Java、EL、JSTL 与 JSP 内联/引用 JavaScript。

## 更新内容

- **Java / EL**：`<% ... %>`、`<%= ... %>`、`${...}` 中的类、方法、字段可悬停、Ctrl+B 跳转；支持 Spring `model.addAttribute` / `request.setAttribute` / `@ModelAttribute` 等模型属性、Lombok getter/setter、泛型与 Map/List 元素类型。
- **JSTL**：`fn:` 函数、`c:forEach` 元素类型、`c:set` / `useBean` 变量、include 与 taglib 跳转。
- **JavaScript**：JSP `<script>` 内联脚本和 `<script src>` 引用文件中的函数、变量、类可悬停/跳转/补全/签名帮助，例如 `calculateTotal()` → 引用的 `app.js:42`。
- **外部源码**：自动索引本地 Maven `*-sources.jar` 和 JDK `src.zip`，servlet/JSTL/Spring 方法可看真实 Javadoc 并跳转源码。
- **编辑器能力**：补全、签名帮助、诊断、文档大纲、文档链接、折叠、工作区符号。
- **安装**：Windows `install.ps1`、macOS/Linux `install.sh`；也支持 OpenIDEA **Settings › Languages & Frameworks › Language Servers → Add Language Server…** 直接注册。
- **修复**：安装目录不再使用 OpenIDEA `tools` 目录，避免启动时被迁移到 local data 导致 `Cannot find module`。

## 使用方式

### 方式 A：OpenIDEA 设置页（推荐）

1. 安装 **Node.js 20+**。
2. 解压本发行版到稳定目录。
3. OpenIDEA → **Settings › Languages & Frameworks › Language Servers → Add Language Server…**
   - **Command**：`node`（或 `node.exe` 绝对路径）
   - **Arguments**：`<解压目录>/server.js --stdio`
   - **Languages**：`jsp`
   - **Root markers**：`pom.xml`, `.git`
4. 保存并打开 `.jsp`。

### 方式 B：安装脚本

```powershell
# Windows
pwsh -NoProfile -ExecutionPolicy Bypass -File .\install\install.ps1
```

```bash
# macOS / Linux
bash ./install/install.sh
```

脚本会安装服务器并写用户语言定义；安装后需完全退出 OpenIDEA 再启动。

### 可选参数

```text
--maven-repo <本地 Maven 仓库>   # 默认自动检测 ~/.m2/repository
--jdk-src <JDK src.zip>          # 默认自动检测 JAVA_HOME
--cache <缓存目录>               # 解压的外部源码
--log-file <日志>                # 服务器日志
```

## 验证

- `npm test`：语法检查 + 解析器单测通过。
- 在一个大型 Spring MVC + JSP 项目上完成全量索引，JSP 语法检查 0 错误。
- 验证了 EL 属性/模型属性、JSTL 函数、`c:forEach` 元素类型。
- 验证了 JSP 内联 JS 函数跳转与外部 JS 文件引用。

## 已知限制

- 启发式 Java/JS 分析，不是编译器；重载、复杂泛型、lambda、匿名类可能推断不出。
- 不支持格式化、重命名、引用查找、代码操作。
- JS 对象属性（`obj.method()`）暂不推断对象类型；裸函数和 `window.method()` 支持。
- 不访问网络；只读本地项目、Maven 源码和 JDK 源码。

## 链接

- 源码与文档：https://github.com/Johnny5826/openidea-jsp-lsp
- 分发方式：`docs/DISTRIBUTION.md`

**Full Changelog**: https://github.com/Johnny5826/openidea-jsp-lsp/commits/v0.2.0
