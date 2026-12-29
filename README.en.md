# OpenIDEA JSP Language Server

A local, dependency-free Node.js language server for `.jsp`, `.jspf`, `.tag` and `.tagx` files in [OpenIDEA](https://openidea.sh). It adds Java/EL navigation and JavaScript navigation inside JSP `<script>` blocks.

## Features

- Hover and Go to Definition for Java symbols used in `<% ... %>`, `<%= ... %>`, `<%! ... %>`, `${...}` and `#{...}`.
- EL properties resolve to getters/fields, including Lombok `@Data` / `@Getter` / `@Setter`.
- Model attributes from Spring `model.addAttribute`, `request/session.setAttribute`, `mv.addObject`, `map.put`, `@ModelAttribute` and `@SessionAttributes`.
- JSTL `fn:` functions and `c:forEach` element types.
- JSP includes, taglibs, `tagdir` tags and `jsp:useBean` navigation.
- JavaScript functions in inline `<script>`, referenced `<script src="...">` files, `on*` event attributes (`onclick`, `onLoad`, ...) and `href="javascript:..."`: hover, definition, completion and signature help. `<%=basePath%>` script paths and legacy `WebRoot` projects resolve against the web root; duplicate global functions prefer the last-loaded definition.
- CSS classes in HTML `class="..."` attributes: hover and Go to Definition navigate to `.class` selectors in the page's `<style>` blocks, linked/imported local stylesheets, or the project-wide CSS index. Stylesheet paths may use `<%=basePath%>` / `${pageContext.request.contextPath}`, `/`-rooted and relative forms.
- External Java sources from Maven `*-sources.jar` and the JDK `src.zip`.
- Completion, signature help, document symbols, document links, folding, diagnostics and workspace symbols.

## Requirements

- OpenIDEA (external language-server model).
- Node.js 20 or newer.
- Optional but recommended: a local Maven repository and JDK `src.zip` for external Java symbols.

## Install (recommended: OpenIDEA Settings UI)

1. Put this folder somewhere stable, for example `C:\Tools\openidea-jsp-lsp`.
2. Open **Settings › Languages & Frameworks › Language Servers** in OpenIDEA.
3. Choose **Add Language Server…**.
4. Fill in:
   - **Command**: `node` (or the absolute path to `node.exe` / `node`).
   - **Arguments**: `C:\Tools\openidea-jsp-lsp\server.js --stdio`
   - **Languages**: `jsp`
   - **Root markers**: `pom.xml`, `.git`
5. Save and open a `.jsp` file.

The settings page can also set arguments such as `--maven-repo <maven-repository> --jdk-src <jdk>\src.zip`. According to OpenIDEA documentation, settings changes are applied without restarting the IDE; if the server does not start, reopen the project.

## Install (automated scripts)

- Windows: `pwsh -NoProfile -ExecutionPolicy Bypass -File .\install\install.ps1`
- macOS/Linux: `bash ./install/install.sh`
- Uninstall: `install\uninstall.ps1` / `install/uninstall.sh`

The scripts copy the server to a stable user directory and, on Windows, write a user language definition that attaches the server to the built-in `jsp` language. Restart OpenIDEA after the script.

## Usage examples

- `${account.name}` → hover `Account.getName()`; Ctrl+B goes to the field or getter.
- `${order.total}` → model attribute type resolved from Java controllers.
- `${fn:substring(order.createdAt, 0, 10)}` → JSTL function signature and source.
- `<c:forEach items="${list}" var="item">${item.name}</c:forEach>` → element type of `item`.
- `calculateTotal()` in a JSP `<script>` → definition in the referenced JS file.
- `<div class="bg-blue weui-header">` → hover shows the CSS rule; Ctrl+B / Ctrl+click goes to `.bg-blue` / `.weui-header` in the linked stylesheet.

## Why not a regular `.oiplugin`?

OpenIDEA plugins cannot override a built-in language's id or extensions. `jsp` and `.jsp/.jspf/.tag` are already built in, so a plugin cannot attach an external LSP to the built-in JSP language. Use **Add Language Server…** (this document) or the installer's user language definition. A WASM provider plugin would be a separate implementation.

## Distribution

See [docs/DISTRIBUTION.md](docs/DISTRIBUTION.md) for GitHub Releases, npm, OpenIDEA's community plugin registry, and the upstream built-in-language option.

## Limitations

- Heuristic Java/JS analysis, not a compiler.
- No formatting, rename, find references or code actions.
- No network access; the server reads local project files, Maven sources and JDK sources only.

## License

MIT. See [LICENSE](LICENSE).
