"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { fileURLToPath } = require("url");
const { execFile } = require("child_process");
const { Plugin, PluginSettingTab, Setting, Menu, Notice, MarkdownView } = require("obsidian");
const { shell } = require("electron");

const DRAG_THRESHOLD_PX = 5;
const MAX_INLINE_CODE_LEN = 512;
const OBSIDIAN_NOTE_EXTS = new Set([".md", ".canvas"]);

const DIRECT_EXTERNAL_SCHEMES = new Set([
  "vscode:",
  "cursor:",
  "windsurf:",
  "antigravity:",
  "zed:",
  "mailto:",
  "iterm2:",
]);

const EDITORS = {
  vscode: {
    label: "VS Code",
    scheme: "vscode",
    cliCandidates: [
      "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
      "/opt/homebrew/bin/code",
      "/usr/local/bin/code",
      "code",
    ],
  },
  cursor: {
    label: "Cursor",
    scheme: "cursor",
    cliCandidates: [
      "/Applications/Cursor.app/Contents/Resources/app/bin/cursor",
      "/opt/homebrew/bin/cursor",
      "/usr/local/bin/cursor",
      "cursor",
    ],
  },
  windsurf: {
    label: "Windsurf",
    scheme: "windsurf",
    cliCandidates: [
      "/Applications/Windsurf.app/Contents/Resources/app/bin/windsurf",
      "/opt/homebrew/bin/windsurf",
      "/usr/local/bin/windsurf",
      "windsurf",
    ],
  },
  antigravity: {
    label: "Antigravity IDE",
    scheme: "antigravity",
    cliCandidates: [
      "/Applications/Antigravity.app/Contents/Resources/app/bin/antigravity",
      "/Applications/Antigravity IDE.app/Contents/Resources/app/bin/antigravity",
      "antigravity",
    ],
  },
  zed: {
    label: "Zed",
    scheme: "zed",
    cliCandidates: ["/opt/homebrew/bin/zed", "/usr/local/bin/zed", "zed"],
  },
  system: {
    label: "System Default App",
    scheme: null,
    cliCandidates: [],
  },
};

const DEFAULT_SETTINGS = {
  editor: "vscode",
  customCliPath: "",
  openVaultNotesInObsidian: true,
  enableInlineCodeLinks: true,
  handleWebLinks: true,
};

function getEditorConfig(editorId) {
  return EDITORS[editorId] || EDITORS.vscode;
}

function parseLineHash(hash) {
  if (!hash) {
    return { line: null, column: null };
  }
  // Matches #L10, #L10-L20, #L10C5, #L10:5
  const match = hash.match(/^#L(\d+)(?:(?:C|:)(\d+))?(?:-L\d+(?:(?:C|:)\d+)?)?$/i);
  if (!match) {
    return { line: null, column: null };
  }
  const line = Number.parseInt(match[1], 10);
  const column = match[2] ? Number.parseInt(match[2], 10) : null;
  return { line, column };
}

function splitPathSuffix(rawPath) {
  let filePath = rawPath;
  let line = null;
  let column = null;

  const hashIdx = filePath.indexOf("#");
  if (hashIdx >= 0) {
    const parsedHash = parseLineHash(filePath.slice(hashIdx));
    if (parsedHash.line !== null) {
      filePath = filePath.slice(0, hashIdx);
      line = parsedHash.line;
      column = parsedHash.column;
    }
  }

  // Strip :line:col or :line only when the literal path does not exist on disk.
  if (line === null && !fs.existsSync(filePath)) {
    const lineColMatch = filePath.match(/^(.*):(\d+):(\d+)$/);
    if (lineColMatch && !/^[a-zA-Z]:$/.test(lineColMatch[1]) && fs.existsSync(lineColMatch[1])) {
      filePath = lineColMatch[1];
      line = Number.parseInt(lineColMatch[2], 10);
      column = Number.parseInt(lineColMatch[3], 10);
    } else {
      const lineOnlyMatch = filePath.match(/^(.*):(\d+)$/);
      if (lineOnlyMatch && !/^[a-zA-Z]:$/.test(lineOnlyMatch[1]) && fs.existsSync(lineOnlyMatch[1])) {
        filePath = lineOnlyMatch[1];
        line = Number.parseInt(lineOnlyMatch[2], 10);
      }
    }
  }

  return { filePath, line, column };
}

function parseFileUrl(rawHref) {
  if (typeof rawHref !== "string" || !/^file:/i.test(rawHref.trim())) {
    return null;
  }

  let filePath = null;
  let hash = "";

  try {
    const parsed = new URL(rawHref.trim());
    hash = parsed.hash || "";
    parsed.hash = "";
    parsed.search = "";
    filePath = fileURLToPath(parsed);
  } catch {
    // Fallback for file:// links containing unencoded spaces or non-ASCII characters.
    const trimmed = rawHref.trim();
    const hashIdx = trimmed.indexOf("#");
    const withoutHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
    hash = hashIdx >= 0 ? trimmed.slice(hashIdx) : "";
    let stripped = withoutHash.replace(/^file:\/\//i, "");
    if (/^\/[a-zA-Z]:[\\/]/.test(stripped)) {
      stripped = stripped.slice(1);
    }
    try {
      filePath = decodeURIComponent(stripped);
    } catch {
      filePath = stripped;
    }
  }

  if (!filePath) {
    return null;
  }

  const fromHash = parseLineHash(hash);
  if (fromHash.line !== null) {
    return { filePath, line: fromHash.line, column: fromHash.column };
  }
  return splitPathSuffix(filePath);
}

function normalizeWebUrl(rawText) {
  const trimmed = rawText.trim();
  if (/^https?:\/\/\S+$/i.test(trimmed)) {
    try {
      return new URL(trimmed).href;
    } catch {
      return null;
    }
  }
  if (/^www\.[^\s/$.?#].\S*$/i.test(trimmed)) {
    try {
      return new URL(`https://${trimmed}`).href;
    } catch {
      return null;
    }
  }
  return null;
}

function buildEditorUrl(scheme, filePath, line, column) {
  const normalized = filePath.replace(/\\/g, "/");
  const prefixed = normalized.startsWith("/") ? normalized : `/${normalized}`;

  const encodedPath = prefixed
    .split("/")
    .map((segment, idx) => {
      // Keep Windows drive letter (e.g. C:) unencoded for editor URL schemes.
      if (idx === 1 && /^[a-zA-Z]:$/.test(segment)) {
        return segment;
      }
      return encodeURIComponent(segment);
    })
    .join("/");

  let target = `${scheme}://file${encodedPath}`;
  if (line !== null) {
    target += `:${line}`;
    if (column !== null) {
      target += `:${column}`;
    }
  }
  return target;
}

function safeRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function getVaultBasePath(app) {
  const adapter = app && app.vault && app.vault.adapter;
  if (!adapter || typeof adapter.getBasePath !== "function") {
    return null;
  }
  return adapter.getBasePath();
}

function findVaultNotePath(app, filePath) {
  const basePath = getVaultBasePath(app);
  if (!basePath) {
    return null;
  }

  const vaultRoot = safeRealpath(basePath);
  const resolved = safeRealpath(filePath);
  const rel = path.relative(vaultRoot, resolved);

  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }

  const relPosix = rel.split(path.sep).join("/");
  const ext = path.extname(relPosix).toLowerCase();
  if (!OBSIDIAN_NOTE_EXTS.has(ext)) {
    return null;
  }

  // Only route to Obsidian when indexed by the Vault (excludes .obsidian/.claudian/etc.).
  const vaultFile = app.vault.getAbstractFileByPath(relPosix);
  return vaultFile ? relPosix : null;
}

function buildFileTarget(app, filePath, line, column) {
  let exists = false;
  let isDir = false;
  try {
    const stat = fs.statSync(filePath);
    exists = true;
    isDir = stat.isDirectory();
  } catch {
    exists = false;
  }

  const vaultNotePath = exists && !isDir ? findVaultNotePath(app, filePath) : null;
  return {
    kind: "file",
    filePath,
    line,
    column,
    exists,
    isDir,
    vaultNotePath,
  };
}

function tryDecodePath(rawPath) {
  try {
    return decodeURIComponent(rawPath);
  } catch {
    return rawPath;
  }
}

function isWindowsAbsPath(value) {
  return /^[a-zA-Z]:[\\/]/.test(value);
}

function resolveTarget(rawText, app, options = {}) {
  if (typeof rawText !== "string") {
    return null;
  }
  const trimmed = rawText.trim();
  if (!trimmed || trimmed.includes("\n")) {
    return null;
  }

  // 1. Web URLs (https://, http://, www.)
  const webUrl = normalizeWebUrl(trimmed);
  if (webUrl) {
    return { kind: "web", url: webUrl };
  }

  // 2. Explicit file:// URLs (handled even if missing so the user sees a clear notice)
  if (/^file:/i.test(trimmed)) {
    const parsed = parseFileUrl(trimmed);
    if (!parsed) {
      return null;
    }
    return buildFileTarget(app, parsed.filePath, parsed.line, parsed.column);
  }

  // 3. Direct desktop URL schemes (exclude Windows drive letters like C:\...)
  if (!isWindowsAbsPath(trimmed)) {
    const schemeMatch = trimmed.match(/^([a-z][a-z0-9+\-.]*:)/i);
    if (schemeMatch) {
      const scheme = schemeMatch[1].toLowerCase();
      if (DIRECT_EXTERNAL_SCHEMES.has(scheme)) {
        return { kind: "scheme", url: trimmed };
      }
      return null;
    }
  }

  // 4. Local paths: absolute (/..., C:\...), home (~/...), or Vault-relative.
  // Require real existence on disk to avoid false positives on ordinary inline code.
  let candidate = trimmed;
  if (candidate === "~" || candidate.startsWith("~/") || candidate.startsWith("~\\")) {
    candidate = path.join(os.homedir(), candidate.slice(2));
  } else if (candidate.startsWith("/") || isWindowsAbsPath(candidate)) {
    candidate = tryDecodePath(candidate);
  } else {
    const vaultBase = getVaultBasePath(app);
    if (!vaultBase) {
      return null;
    }
    if (!candidate.includes("/") && !candidate.includes("\\") && !candidate.includes(".")) {
      return null;
    }
    candidate = path.resolve(vaultBase, tryDecodePath(candidate));
  }

  const parsed = splitPathSuffix(candidate);
  const target = buildFileTarget(app, parsed.filePath, parsed.line, parsed.column);
  if (!target.exists && !options.allowMissingAbsolutePath) {
    return null;
  }

  if (options.skipIndexedVaultNotes && target.vaultNotePath) {
    return null;
  }

  return target;
}

function isWebViewerEnabled(app) {
  try {
    const webviewer = app.internalPlugins && app.internalPlugins.getPluginById("webviewer");
    return Boolean(webviewer && webviewer.enabled);
  } catch {
    return false;
  }
}

function pickCliBinary(editorConfig, customCliPath) {
  if (customCliPath && customCliPath.trim()) {
    return customCliPath.trim();
  }
  for (const candidate of editorConfig.cliCandidates) {
    if (!candidate.includes("/") && !candidate.includes("\\")) {
      return candidate;
    }
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function openInEditor(settings, filePath, line, column) {
  const editorConfig = getEditorConfig(settings.editor);
  if (!editorConfig.scheme) {
    shell.openPath(filePath).then((error) => {
      if (error) new Notice(`Could not open ${filePath}: ${error}`);
    }).catch((error) => {
      new Notice(`Could not open ${filePath}: ${error.message}`);
    });
    return;
  }

  const editorUrl = buildEditorUrl(editorConfig.scheme, filePath, line, column);
  shell.openExternal(editorUrl).catch(() => {
    const cliBin = pickCliBinary(editorConfig, settings.customCliPath);
    if (!cliBin) {
      new Notice(`Failed to open in ${editorConfig.label}: ${path.basename(filePath)}`);
      return;
    }
    let cliTarget = filePath;
    if (line !== null) {
      cliTarget += `:${line}`;
      if (column !== null) {
        cliTarget += `:${column}`;
      }
    }
    const args = settings.editor === "zed" ? [cliTarget] : ["-g", cliTarget];
    execFile(cliBin, args, (err) => {
      if (err) {
        new Notice(`Failed to open in ${editorConfig.label}: ${path.basename(filePath)}`);
      }
    });
  });
}

function openInFileManager(filePath, isDir) {
  if (!fs.existsSync(filePath)) {
    new Notice(`Path not found: ${filePath}`);
    return;
  }
  if (isDir) {
    shell.openPath(filePath);
  } else {
    shell.showItemInFolder(filePath);
  }
}

class OpenInEditorSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("Default editor")
      .setDesc("Application used to open external files, folders, and code paths.")
      .addDropdown((dropdown) => {
        for (const [id, cfg] of Object.entries(EDITORS)) {
          dropdown.addOption(id, cfg.label);
        }
        dropdown
          .setValue(this.plugin.settings.editor)
          .onChange(async (value) => {
            this.plugin.settings.editor = value;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("Open Vault Markdown notes in Obsidian")
      .setDesc(
        "When enabled, file:// and inline paths pointing to indexed .md/.canvas files inside this Vault open in Obsidian. Hold Alt/Option while clicking to force the external editor."
      )
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.openVaultNotesInObsidian)
          .onChange(async (value) => {
            this.plugin.settings.openVaultNotesInObsidian = value;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("Clickable inline code paths & URLs")
      .setDesc(
        "Allow clicking inline code chips containing existing paths (e.g. ~/repo/file.py:42) or web URLs. Plain click in Reading view & plugin views (like Claudian); Cmd/Ctrl+Click in Live Preview."
      )
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.enableInlineCodeLinks)
          .onChange(async (value) => {
            this.plugin.settings.enableInlineCodeLinks = value;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("Handle web links")
      .setDesc(
        "Open http(s):// and www. links in your default browser and add a right-click menu. Automatically yields if Obsidian Web Viewer is enabled."
      )
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.handleWebLinks)
          .onChange(async (value) => {
            this.plugin.settings.handleWebLinks = value;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("Custom CLI fallback path (optional)")
      .setDesc("Used only if the editor URL scheme fails to launch. Leave blank for auto-detection.")
      .addText((text) => {
        text
          .setPlaceholder("/opt/homebrew/bin/code")
          .setValue(this.plugin.settings.customCliPath)
          .onChange(async (value) => {
            this.plugin.settings.customCliPath = value.trim();
            await this.plugin.saveSettings();
          });
      });
  }
}

class OpenInEditorPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.addSettingTab(new OpenInEditorSettingTab(this.app, this));

    this.windowCleanups = new Map();
    this.attachToWindow(window);

    this.registerEvent(
      this.app.workspace.on("window-open", (_workspaceWindow, win) => {
        this.attachToWindow(win);
      })
    );

    this.registerEvent(
      this.app.workspace.on("window-close", (_workspaceWindow, win) => {
        this.detachFromWindow(win);
      })
    );
  }

  onunload() {
    for (const cleanup of this.windowCleanups.values()) {
      cleanup();
    }
    this.windowCleanups.clear();
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  resolveFromCodeMirror(domTarget) {
    const linkToken = domTarget.closest(".cm-link, .cm-url");
    const editorElement = linkToken?.closest(".cm-editor");
    if (!editorElement) return null;

    // Live Preview tables use a separate CodeMirror editor for the active cell.
    const activeEditor = this.app.workspace.activeEditor?.editor?.cm;
    const editor = activeEditor?.constructor.findFromDOM?.(editorElement);
    if (!editor) return null;

    const position = editor.posAtDOM(linkToken);
    const line = editor.state.doc.lineAt(position);
    const offset = position - line.from;
    const markdownLink = /(?<![!\\])\[(?:\\.|[^\]\\])*\]\(\s*(?:<(\/(?!\/)[^>\n]*)>|(\/(?!\/)(?:\\.|[^\s()\\]|\([^()\n]*\))+))(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?\s*\)/g;
    for (const match of line.text.matchAll(markdownLink)) {
      if (offset < match.index || offset >= match.index + match[0].length) continue;

      const filePath = (match[1] || match[2]).replace(/\\([\\()[\]<> ])/g, "$1");
      const target = resolveTarget(filePath, this.app, { allowMissingAbsolutePath: true });
      if (target) return { target, source: "anchor", element: linkToken };
    }
    return null;
  }

  resolveFromDomTarget(domTarget, { allowCode, isModKey, isContextMenu }) {
    if (!domTarget || typeof domTarget.closest !== "function") {
      return null;
    }

    const anchor = domTarget.closest("a[href], a[data-href]");
    if (anchor) {
      const rawHref = anchor.getAttribute("data-href") || anchor.getAttribute("href");
      if (!rawHref || rawHref.startsWith("#")) {
        return null;
      }

      const trimmedHref = rawHref.trim();
      const isInternal = anchor.classList.contains("internal-link");
      const isExplicitExternal =
        /^(file|https?|vscode|cursor|windsurf|antigravity|zed|mailto|iterm2):/i.test(trimmedHref);
      const isHomeOrAbs =
        trimmedHref.startsWith("/") ||
        trimmedHref.startsWith("~/") ||
        trimmedHref.startsWith("~\\") ||
        isWindowsAbsPath(trimmedHref);

      // Keep Obsidian's native internal-link behavior (hover preview, headings, context menu)
      // for indexed Vault notes, while rescuing hidden files (.obsidian/...) and absolute/home links.
      const skipIndexedVaultNotes = isInternal && !isExplicitExternal && !isHomeOrAbs;
      const target = resolveTarget(trimmedHref, this.app, {
        skipIndexedVaultNotes,
        allowMissingAbsolutePath: trimmedHref.startsWith("/") && !trimmedHref.startsWith("//"),
      });
      if (!target) {
        return null;
      }

      if (target.kind === "web") {
        if (!this.settings.handleWebLinks) {
          return null;
        }
        if (isWebViewerEnabled(this.app) && !isContextMenu) {
          return null;
        }
      }

      return { target, source: "anchor", element: anchor };
    }

    const markdownLink = this.resolveFromCodeMirror(domTarget);
    if (markdownLink) return markdownLink;

    if (!allowCode || !this.settings.enableInlineCodeLinks) {
      return null;
    }

    const codeEl = domTarget.closest("code");
    if (!codeEl || codeEl.closest("pre, a")) {
      return null;
    }

    // Inside Live Preview / Source editors, require Cmd/Ctrl+Click so plain clicks still place the caret.
    const inEditor = Boolean(codeEl.closest(".cm-content"));
    if (inEditor && !isModKey && !isContextMenu) {
      return null;
    }

    const text = (codeEl.textContent || "").trim();
    if (!text || text.length > MAX_INLINE_CODE_LEN || text.includes("\n")) {
      return null;
    }

    const target = resolveTarget(text, this.app);
    if (!target) {
      return null;
    }
    if (target.kind === "web" && !this.settings.handleWebLinks) {
      return null;
    }

    return { target, source: "code", element: codeEl };
  }

  async openResolvedTarget(target, options = {}) {
    if (!target) {
      return false;
    }

    if (target.kind === "web" || target.kind === "scheme") {
      await shell.openExternal(target.url);
      return true;
    }

    if (target.kind === "file") {
      if (!target.exists) {
        new Notice(`File not found: ${target.filePath}`);
        return true;
      }

      if (options.openInFileManager) {
        openInFileManager(target.filePath, target.isDir);
        return true;
      }

      const openInObsidian =
        !options.forceEditor &&
        !target.isDir &&
        this.settings.openVaultNotesInObsidian &&
        Boolean(target.vaultNotePath);

      if (openInObsidian) {
        await this.app.workspace.openLinkText(target.vaultNotePath, "", "tab");
        if (target.line !== null) {
          this.jumpActiveEditorToLine(target.line, target.column);
        }
        return true;
      }

      openInEditor(this.settings, target.filePath, target.line, target.column);
      return true;
    }

    return false;
  }

  jumpActiveEditorToLine(line, column) {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || !view.editor) {
      return;
    }
    const zeroBasedLine = Math.max(0, line - 1);
    const ch = column !== null ? Math.max(0, column - 1) : 0;
    view.editor.setCursor({ line: zeroBasedLine, ch });
    view.editor.scrollIntoView(
      { from: { line: zeroBasedLine, ch }, to: { line: zeroBasedLine, ch } },
      true
    );
  }

  buildTooltip(target, inEditor) {
    const mod = process.platform === "darwin" ? "Cmd" : "Ctrl";
    const action = inEditor ? `${mod}+Click` : "Click";
    if (target.kind === "web") {
      return `${action} to open in browser: ${target.url}`;
    }
    if (target.kind === "scheme") {
      return `${action} to open: ${target.url}`;
    }
    const editorLabel = getEditorConfig(this.settings.editor).label;
    if (this.settings.openVaultNotesInObsidian && target.vaultNotePath) {
      return `${action} to open in Obsidian (Alt+Click for ${editorLabel}): ${target.vaultNotePath}`;
    }
    return `${action} to open in ${editorLabel}: ${target.filePath}`;
  }

  attachToWindow(win) {
    if (!win || this.windowCleanups.has(win)) {
      return;
    }

    const doc = win.document;
    let pointerDownPos = null;
    const revealLabel = process.platform === "darwin" ? "Finder" : "File Explorer";

    const onMouseDown = (evt) => {
      if (evt.button === 0 || evt.button === 1) {
        pointerDownPos = { x: evt.clientX, y: evt.clientY };
      }
    };

    // Lazily style hoverable inline <code> paths/URLs without MutationObserver overhead.
    const onMouseOver = (evt) => {
      if (!this.settings.enableInlineCodeLinks) {
        return;
      }
      const target = evt.target;
      if (!target || typeof target.closest !== "function") {
        return;
      }
      const codeEl = target.closest("code");
      if (!codeEl || codeEl.dataset.openInEditorChecked === "1") {
        return;
      }
      if (codeEl.closest("pre, a")) {
        return;
      }
      codeEl.dataset.openInEditorChecked = "1";

      const resolved = this.resolveFromDomTarget(codeEl, {
        allowCode: true,
        isModKey: true,
        isContextMenu: false,
      });
      if (!resolved || resolved.source !== "code") {
        return;
      }

      const inEditor = Boolean(codeEl.closest(".cm-content"));
      if (!inEditor) {
        codeEl.style.cursor = "pointer";
        codeEl.style.textDecoration = "underline";
        codeEl.style.textDecorationStyle = "dotted";
        codeEl.style.textUnderlineOffset = "2px";
      }
      codeEl.title = this.buildTooltip(resolved.target, inEditor);
    };

    const onClick = (evt) => {
      if (evt.type === "click" && evt.button !== 0) {
        return;
      }
      if (evt.type === "auxclick" && evt.button !== 1) {
        return;
      }

      if (pointerDownPos) {
        const dx = evt.clientX - pointerDownPos.x;
        const dy = evt.clientY - pointerDownPos.y;
        pointerDownPos = null;
        // Do not hijack clicks when the user dragged to select text.
        if (Math.hypot(dx, dy) > DRAG_THRESHOLD_PX) {
          return;
        }
      }

      const isModKey = evt.metaKey || evt.ctrlKey;
      const resolved = this.resolveFromDomTarget(evt.target, {
        allowCode: true,
        isModKey,
        isContextMenu: false,
      });
      if (!resolved) {
        return;
      }

      evt.preventDefault();
      evt.stopPropagation();
      this.openResolvedTarget(resolved.target, { forceEditor: evt.altKey });
    };

    const onContextMenu = (evt) => {
      const resolved = this.resolveFromDomTarget(evt.target, {
        allowCode: true,
        isModKey: false,
        isContextMenu: true,
      });
      if (!resolved) {
        return;
      }

      const { target } = resolved;
      evt.preventDefault();
      evt.stopPropagation();

      const menu = new Menu();
      const editorLabel = getEditorConfig(this.settings.editor).label;

      if (target.kind === "web") {
        menu.addItem((item) => {
          item
            .setTitle("Open in Browser")
            .setIcon("globe")
            .onClick(() => {
              this.openResolvedTarget(target);
            });
        });
        menu.addItem((item) => {
          item
            .setTitle("Copy URL")
            .setIcon("copy")
            .onClick(() => {
              win.navigator.clipboard.writeText(target.url);
              new Notice("Copied URL");
            });
        });
      } else if (target.kind === "scheme") {
        menu.addItem((item) => {
          item
            .setTitle("Open External Link")
            .setIcon("external-link")
            .onClick(() => {
              this.openResolvedTarget(target);
            });
        });
        menu.addItem((item) => {
          item
            .setTitle("Copy Link")
            .setIcon("copy")
            .onClick(() => {
              win.navigator.clipboard.writeText(target.url);
              new Notice("Copied link");
            });
        });
      } else if (target.kind === "file") {
        menu.addItem((item) => {
          item
            .setTitle(
              target.isDir
                ? `Open Folder in ${editorLabel}`
                : `Open in ${editorLabel}`
            )
            .setIcon("code")
            .onClick(() => {
              this.openResolvedTarget(target, { forceEditor: true });
            });
        });

        if (target.vaultNotePath) {
          menu.addItem((item) => {
            item
              .setTitle("Open in Obsidian")
              .setIcon("file-text")
              .onClick(() => {
                this.openResolvedTarget(target, { forceEditor: false });
              });
          });
        }

        menu.addItem((item) => {
          item
            .setTitle(target.isDir ? `Open in ${revealLabel}` : `Reveal in ${revealLabel}`)
            .setIcon("folder-open")
            .onClick(() => {
              this.openResolvedTarget(target, { openInFileManager: true });
            });
        });

        menu.addSeparator();

        menu.addItem((item) => {
          item
            .setTitle("Copy File Path")
            .setIcon("copy")
            .onClick(() => {
              win.navigator.clipboard.writeText(target.filePath);
              new Notice("Copied file path");
            });
        });
      }

      const selectedText = win.getSelection ? win.getSelection().toString() : "";
      if (selectedText) {
        menu.addItem((item) => {
          item
            .setTitle("Copy Selected Text")
            .setIcon("clipboard")
            .onClick(() => {
              win.navigator.clipboard.writeText(selectedText);
            });
        });
      }

      menu.showAtMouseEvent(evt);
    };

    // Intercept Live Preview Cmd/Ctrl+Click (CodeMirror opens external URLs via window.open).
    const originalWindowOpen = win.open;
    const plugin = this;
    const patchedOpen = function patchedOpen(url, ...rest) {
      if (typeof url === "string") {
        const target = resolveTarget(url, plugin.app);
        if (target && (target.kind === "file" || target.kind === "scheme")) {
          plugin.openResolvedTarget(target, { forceEditor: false });
          return null;
        }
        if (
          target &&
          target.kind === "web" &&
          plugin.settings.handleWebLinks &&
          !isWebViewerEnabled(plugin.app)
        ) {
          plugin.openResolvedTarget(target);
          return null;
        }
      }
      return originalWindowOpen.call(this, url, ...rest);
    };

    win.open = patchedOpen;

    doc.addEventListener("mousedown", onMouseDown, true);
    doc.addEventListener("mouseover", onMouseOver, true);
    doc.addEventListener("click", onClick, true);
    doc.addEventListener("auxclick", onClick, true);
    doc.addEventListener("contextmenu", onContextMenu, true);

    this.windowCleanups.set(win, () => {
      doc.removeEventListener("mousedown", onMouseDown, true);
      doc.removeEventListener("mouseover", onMouseOver, true);
      doc.removeEventListener("click", onClick, true);
      doc.removeEventListener("auxclick", onClick, true);
      doc.removeEventListener("contextmenu", onContextMenu, true);
      if (win.open === patchedOpen) {
        win.open = originalWindowOpen;
      }
    });
  }

  detachFromWindow(win) {
    const cleanup = this.windowCleanups.get(win);
    if (cleanup) {
      cleanup();
      this.windowCleanups.delete(win);
    }
  }
}

module.exports = OpenInEditorPlugin;
module.exports._test = {
  EDITORS,
  DEFAULT_SETTINGS,
  parseFileUrl,
  parseLineHash,
  splitPathSuffix,
  normalizeWebUrl,
  buildEditorUrl,
  resolveTarget,
};
