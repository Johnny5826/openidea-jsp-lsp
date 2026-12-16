# 让别人使用 OpenIDEA JSP Language Server

本文整理 OpenIDEA 当前（2026-12）支持的分发方式，并给出推荐顺序。核心结论：

1. **最终用户最省事**：OpenIDEA **Settings › Languages & Frameworks › Language Servers → Add Language Server…**，填 command / languages / root markers，不改 `jsp.toml`。
2. **自动化安装**：本仓库的 `install.ps1`（Windows）和 `install.sh`（macOS/Linux）。
3. **npm 全局安装**：`npm i -g openidea-jsp-lsp`，然后 Add Language Server 的 command 填 `openidea-jsp-lsp`。
4. **提交到 OpenIDEA 内置语言**：体验最好，但需要 OpenIDEA 维护者接受。
5. **社区插件市场 `.oiplugin`**：可以做，但**不能直接挂到内置 JSP 上**；只能新语言 id + File Types 映射，或改写成 WASM provider 插件。

---

## 方案 A：OpenIDEA Settings → Add Language Server（推荐）

适用：所有用户，不需要改配置文件，不需要安装脚本。

1. 安装 **Node.js 20+**（`node --version`）。
2. 把本仓库放到一个稳定目录，例如：
   - Windows：`C:\Tools\openidea-jsp-lsp`
   - macOS/Linux：`~/Tools/openidea-jsp-lsp`
3. OpenIDEA 中打开 **Settings › Languages & Frameworks › Language Servers**（或 Find Action 搜 “Language Servers”）。
4. 点 **Add Language Server…**，填写：
   - **Command**：`node`，或 `node.exe`/`node` 的绝对路径。
   - **Arguments**：`<项目目录>/server.js --stdio`
     - 可选：`--maven-repo <本地 Maven 仓库>`、`--jdk-src <JDK src.zip>`、`--cache <缓存目录>`、`--log-file <日志>`。
   - **Languages**：`jsp`（服务器也适用于 `jspf`/`tag`/`tagx`，它们使用同一个 `jsp` language id）。
   - **Root markers**：`pom.xml`、`.git`。
5. 保存，打开任意 `.jsp` 文件。

示例参数（Windows）：

```
Command:   C:\Program Files\nodejs\node.exe
Arguments: C:\Tools\openidea-jsp-lsp\server.js --stdio --maven-repo <maven-repository> --jdk-src <jdk>\src.zip
Languages: jsp
Root markers: pom.xml, .git
```

说明：

- OpenIDEA 官方文档明确写了 **Add Language Server… registers a server that no definition knows about: give its command, the languages it serves and its root markers.**
- 设置页的改动按官方说明通常**无需重启 IDE**；若服务器未启动，关闭/重新打开项目，或重启 IDE。
- 首次打开 JSP 会建立 Java/模型属性索引（约 3–8 秒），日志在 `--log-file` 指定位置（默认可用 `%LOCALAPPDATA%\OpenIDEA-JSP-LSP\jsp-lsp.log`）。

这是最推荐的分发方式，因为它绕过了“插件不能覆盖内置 JSP 定义”的限制，也不需要用户理解 `languages/jsp.toml`。

---

## 方案 B：安装脚本（自动化）

适用：希望一条命令完成安装的用户；Windows 或 macOS/Linux。

### Windows

```powershell
cd <path-to-openidea-jsp-lsp>
pwsh -NoProfile -ExecutionPolicy Bypass -File .\install\install.ps1 `
  -MavenRepo "<maven-repository>" `
  -JdkSrc "<jdk>\src.zip"
```

### macOS / Linux

```bash
cd ~/Tools/openidea-jsp-lsp
bash ./install/install.sh
```

脚本会：

- 把 `server.js`、`lib/`、`package.json` 复制到稳定目录：
  - Windows：`%LOCALAPPDATA%\OpenIDEA-JSP-LSP\server`
  - macOS/Linux：`${XDG_DATA_HOME:-~/.local/share}/OpenIDEA-JSP-LSP/server`
- 在 OpenIDEA 配置目录写入/覆盖 `languages/jsp.toml`，复制内置 JSP 字段并追加 `[[language-servers]]`；
- 备份原 `jsp.toml`；
- 生成 `install-info.json`，打印日志路径。

**安装后必须完全退出 OpenIDEA 再启动**：用户语言定义只在启动时读取一次。

注意：不要把服务器安装到 OpenIDEA 的 `tools` 目录。OpenIDEA 启动时会把 `%APPDATA%\ai.l0ng.openidea\tools\...` 迁移到本地数据目录，导致 `jsp.toml` 中的旧路径失效（`Cannot find module`）。脚本默认使用独立目录，已规避。

---

## 方案 C：npm 全局安装

适用：已安装 Node/npm，且希望 `openidea-jsp-lsp` 直接在 PATH 上的用户。

维护者发布：

```bash
cd openidea-jsp-lsp
npm pack                 # 生成 openidea-jsp-lsp-0.3.0.tgz
npm publish              # 需要 npm 账号；当前包名未被占用
```

用户安装：

```bash
npm install -g openidea-jsp-lsp
openidea-jsp-lsp --version
```

然后在 OpenIDEA **Add Language Server…**：

- **Command**：`openidea-jsp-lsp`（Windows 上 npm 会生成 `openidea-jsp-lsp.cmd`）
- **Arguments**：`--stdio`
- **Languages**：`jsp`
- **Root markers**：`pom.xml`、`.git`

`package.json` 已经包含 `bin`、`files`、`engines`、`license` 和 `scripts`（`npm test`），可以直接 `npm pack` 验证包内容。

---

## 方案 D：GitHub Release / 便携 ZIP

适用：不想用 npm、也不想跑脚本的用户。

1. 在 GitHub Release 上传：
   - `openidea-jsp-lsp-0.3.0.zip`（`server.js`、`lib/`、`package.json`、`README`）
   - `SHA256SUMS`
2. 用户解压到任意目录。
3. 按方案 A 在 OpenIDEA 里 Add Language Server，command 指 `node`，arguments 指解压目录的 `server.js --stdio`。
4. 也可以提供 `install.ps1` / `install.sh` 作为可选自动化。

本仓库的 `package.json` 已配置 `files`，`npm pack` 生成的 tgz 也可以直接当作便携包分发。

---

## 方案 E：OpenIDEA 社区插件市场（`.oiplugin`）

OpenIDEA 的插件市场包是 `.oiplugin`（zip），由 `openidea-plugin` 工具 `build/check/pack` 生成，支持 Ed25519 签名、SHA-256 校验和社区 registry（`l0ng-ai/openidea-plugins`）。发布流程大致：

1. `openidea-plugin keygen alice.key`
2. 插件 id 用 `<publisher>.<name>`，例如 `alice.openidea-jsp`
3. `openidea-plugin build`
4. `openidea-plugin pack . --key alice.key --publisher alice`
5. 上传 `.oiplugin` 到 GitHub Release，计算 SHA-256
6. 向 `l0ng-ai/openidea-plugins` 提交 `publishers/alice.toml` 和 `plugins/alice.openidea-jsp.toml`

**但是**：本项目**不适合直接做成当前形态的 `.oiplugin`**：

- OpenIDEA 明确禁止插件覆盖内置/用户语言定义的 **id、扩展名、文件名**；`jsp` 和 `.jsp/.jspf/.tag` 已被内置定义占用。
- 因此插件里写 `id = "jsp"` 会被跳过，无法把外部 LSP 挂到内置 JSP。
- 可行但体验较差的替代：
  1. 插件贡献一个新的 language id（如 `jsp-lsp`），让用户在 **Settings › Editor › File Types** 把 `*.jsp` 映射到它；
  2. 把它改写成 **WASM provider 插件**（`[[contributes.providers]] languages = ["jsp"]`），用 OpenIDEA SDK 实现 hover/definition/completion；这是真正的一键插件，但需要把当前 Node 解析器重写成 Rust/WASM，工作量较大。

**建议**：在当前阶段优先使用方案 A/B/C；如果要在市场发布，先做 WASM provider 版本，或与 OpenIDEA 维护者讨论“给内置语言追加外部 LSP”的官方入口。

---

## 方案 F：提交到 OpenIDEA 内置语言（长期最佳）

OpenIDEA 的内置语言定义在仓库 `languages/jsp.toml`，构建时嵌入。要让所有人开箱即用，可以向 `l0ng-ai/openidea` 提交 PR：

1. 在 `languages/jsp.toml` 增加：

```toml
[[language-servers]]
name = "openidea-jsp-lsp"
command = "openidea-jsp-lsp"
args = ["--stdio"]
root-markers = ["pom.xml", ".git"]
install-hint = "npm i -g openidea-jsp-lsp"
```

2. 在 `crates/ide-tools/src/registry.rs` 增加同名工具的安装条目（如果希望 IDE 内一键安装）。
3. 把 server 发布到 npm/GitHub Release，保证 `command` 可被解析。

这条路体验最好（用户无需手动 Add Language Server），但依赖 OpenIDEA 维护者合并；需要先与上游沟通分发/签名/自动安装策略。

---

## 方案 G：其他编辑器 / 通用 LSP 客户端

服务器本身是标准 stdio LSP，不依赖 OpenIDEA 专有协议。其他编辑器只要有通用 LSP 客户端即可接入：

- VS Code：通用 LSP 客户端扩展或 `vscode-languageclient` 示例工程；文件关联 `jsp`。
- Neovim：`nvim-lspconfig` 的自定义 server 配置，`cmd = { "node", ".../server.js", "--stdio" }`，`filetypes = { "jsp" }`。
- Emacs：`lsp-mode` 的 `lsp-register-client`。

注意：其他编辑器没有 OpenIDEA 的内置 JSP 语法/高亮，需要客户端自己提供 JSP filetype/grammar；本服务器只负责 LSP 能力。

---

## 安全与隐私

- 服务器只读本地项目、Maven 仓库、JDK `src.zip`；不访问网络，不上传源码。
- 外部 Java 源码会解压到本地缓存目录（`--cache`），只读打开。
- 日志可能包含文件路径；分享日志前自行检查。

## 参考

- [OpenIDEA Language servers / Add Language Server](https://github.com/l0ng-ai/openidea/blob/main/docs/en/languages/index.mdx)
- [Add a language（用户语言定义、language-servers 字段）](https://github.com/l0ng-ai/openidea/blob/main/docs/en/languages/adding.mdx)
- [Language features（插件 language server / process 能力）](https://github.com/l0ng-ai/openidea/blob/main/docs/en/plugins/guides/language-features.mdx)
- [Plugin manifest](https://github.com/l0ng-ai/openidea/blob/main/docs/en/plugins/manifest.mdx)
- [Packaging and signing](https://github.com/l0ng-ai/openidea/blob/main/docs/en/plugins/publishing/packaging.mdx)
- [Publish to the marketplace](https://github.com/l0ng-ai/openidea/blob/main/docs/en/plugins/publishing/marketplace.mdx)
- [Community plugin registry](https://github.com/l0ng-ai/openidea-plugins)
- [OpenIDEA language support matrix（JSP 内置无 LSP）](https://openidea.sh/en/languages/index)
