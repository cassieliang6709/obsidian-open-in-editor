"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { pathToFileURL } = require("node:url");

// Stub Obsidian & Electron runtime modules for isolated unit tests.
const origLoad = Module._load;
Module._load = function mockedLoad(req, parent, isMain) {
  if (req === "obsidian") {
    return {
      Plugin: class {},
      PluginSettingTab: class {},
      Setting: class {},
      Menu: class {},
      Notice: class {},
      MarkdownView: class {},
    };
  }
  if (req === "electron") {
    return {
      shell: {
        openExternal: async () => {},
        openPath: async () => {},
        showItemInFolder: () => {},
      },
    };
  }
  return origLoad.apply(this, arguments);
};

const { _test } = require("../main.js");
const { parseFileUrl, parseLineHash, buildEditorUrl, resolveTarget } = _test;

function createFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "open-in-editor-test-"));
  const vaultRoot = path.join(root, "My Vault");
  const externalDir = path.join(root, "external repo");

  fs.mkdirSync(path.join(vaultRoot, "Inbox"), { recursive: true });
  fs.mkdirSync(path.join(vaultRoot, ".obsidian", "plugins", "demo"), { recursive: true });
  fs.mkdirSync(externalDir, { recursive: true });

  const vaultNote = path.join(vaultRoot, "Inbox", "会议纪要 2026.md");
  const hiddenConfig = path.join(vaultRoot, ".obsidian", "plugins", "demo", "main.js");
  const externalFile = path.join(externalDir, "attention.py");

  fs.writeFileSync(vaultNote, "# Note\nline 2\n");
  fs.writeFileSync(hiddenConfig, "console.log('hi');\n");
  fs.writeFileSync(externalFile, "def forward():\n    pass\n");

  const mockApp = {
    vault: {
      adapter: { getBasePath: () => vaultRoot },
      getAbstractFileByPath: (rel) => {
        if (rel.startsWith(".obsidian/")) {
          return null;
        }
        return fs.existsSync(path.join(vaultRoot, rel)) ? { path: rel } : null;
      },
    },
  };

  return {
    root,
    vaultRoot,
    externalDir,
    vaultNote,
    hiddenConfig,
    externalFile,
    mockApp,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test("parseLineHash parses GitHub-style line and column anchors", () => {
  assert.deepEqual(parseLineHash("#L10"), { line: 10, column: null });
  assert.deepEqual(parseLineHash("#L10-L25"), { line: 10, column: null });
  assert.deepEqual(parseLineHash("#L42C7"), { line: 42, column: 7 });
  assert.deepEqual(parseLineHash("#L42:7"), { line: 42, column: 7 });
  assert.deepEqual(parseLineHash("#heading-slug"), { line: null, column: null });
});

test("buildEditorUrl encodes spaces, Unicode, and # while preserving Windows drive letters", () => {
  assert.equal(
    buildEditorUrl("vscode", "/Users/alice/dir with space/中文#1.md", 15, 4),
    "vscode://file/Users/alice/dir%20with%20space/%E4%B8%AD%E6%96%87%231.md:15:4"
  );
  assert.equal(
    buildEditorUrl("cursor", "C:\\Users\\alice\\my repo\\app.py", 20, null),
    "cursor://file/C:/Users/alice/my%20repo/app.py:20"
  );
  assert.equal(
    buildEditorUrl("zed", "/tmp/project", null, null),
    "zed://file/tmp/project"
  );
});

test("resolveTarget handles file://, absolute, Vault-relative, hidden config, and web URLs", () => {
  const fx = createFixture();
  try {
    // 1. file:// with #L10-L20
    const fileUrl = `${pathToFileURL(fx.externalFile).href}#L10-L20`;
    const r1 = resolveTarget(fileUrl, fx.mockApp);
    assert.equal(r1.kind, "file");
    assert.equal(r1.exists, true);
    assert.equal(r1.isDir, false);
    assert.equal(r1.line, 10);
    assert.equal(r1.vaultNotePath, null);

    // 2. Bare absolute path with :line:col
    const r2 = resolveTarget(`${fx.externalFile}:12:3`, fx.mockApp);
    assert.equal(r2.kind, "file");
    assert.equal(r2.exists, true);
    assert.equal(r2.line, 12);
    assert.equal(r2.column, 3);

    // 3. Directory path
    const r3 = resolveTarget(fx.externalDir, fx.mockApp);
    assert.equal(r3.kind, "file");
    assert.equal(r3.exists, true);
    assert.equal(r3.isDir, true);

    // 4. Vault note via file:// (spaces + Unicode)
    const vaultUrl = pathToFileURL(fx.vaultNote).href;
    const r4 = resolveTarget(vaultUrl, fx.mockApp);
    assert.equal(r4.kind, "file");
    assert.equal(r4.vaultNotePath, "Inbox/会议纪要 2026.md");

    // 5. Vault-relative hidden file (.obsidian/...) routes to external editor
    const r5 = resolveTarget(".obsidian/plugins/demo/main.js:5", fx.mockApp);
    assert.equal(r5.kind, "file");
    assert.equal(r5.exists, true);
    assert.equal(r5.line, 5);
    assert.equal(r5.vaultNotePath, null);

    // 6. Web URLs (https and www)
    assert.deepEqual(resolveTarget("https://github.com/example/repo", fx.mockApp), {
      kind: "web",
      url: "https://github.com/example/repo",
    });
    assert.deepEqual(resolveTarget("www.example.com/docs", fx.mockApp), {
      kind: "web",
      url: "https://www.example.com/docs",
    });

    // 7. Editor URL schemes allowed, obsidian:// left to Obsidian
    assert.deepEqual(resolveTarget("cursor://file/tmp/a.py:3", fx.mockApp), {
      kind: "scheme",
      url: "cursor://file/tmp/a.py:3",
    });
    assert.equal(resolveTarget("obsidian://open?vault=demo", fx.mockApp), null);

    // 8. Missing explicit file:// still returns exists:false for clear Notice
    const missing = resolveTarget("file:///definitely/not/here_99999.md", fx.mockApp);
    assert.equal(missing.kind, "file");
    assert.equal(missing.exists, false);

    // 9. False-positive rejection on ordinary inline code
    assert.equal(resolveTarget("/api/v1/users", fx.mockApp), null);
    assert.equal(resolveTarget("foo/bar", fx.mockApp), null);
    assert.equal(resolveTarget("const x = 1", fx.mockApp), null);
    assert.equal(resolveTarget("README", fx.mockApp), null);
  } finally {
    fx.cleanup();
  }
});

test("parseFileUrl handles unencoded spaces in file:// links safely", () => {
  const parsed = parseFileUrl("file:///Users/alice/My Folder/note.md#L8");
  assert.deepEqual(parsed, {
    filePath: "/Users/alice/My Folder/note.md",
    line: 8,
    column: null,
  });
});

test("Live Preview resolves the selected absolute link in a nested table editor", () => {
  const Plugin = require("../main.js");
  const plugin = new Plugin();
  const text = "[first](/first.md) | [second](</missing folder/second.md>)";
  const editorElement = {};
  const token = { closest: (selector) => selector === ".cm-editor" ? editorElement : null };
  const cell = {
    posAtDOM: () => 40 + text.indexOf("second"),
    state: { doc: { lineAt: () => ({ text, from: 40 }) } },
  };
  class Editor {
    static findFromDOM(element) {
      return element === editorElement ? cell : null;
    }
  }
  plugin.app = { workspace: { activeEditor: { editor: { cm: new Editor() } } } };
  const dom = { closest: (selector) => selector === ".cm-link, .cm-url" ? token : null };
  const result = plugin.resolveFromDomTarget(dom, { isModKey: true });
  assert.equal(result.source, "anchor");
  assert.equal(result.target.filePath, "/missing folder/second.md");
  assert.equal(result.target.exists, false);

  cell.posAtDOM = () => 40 + text.indexOf("|");
  assert.equal(plugin.resolveFromDomTarget(dom, {}), null);
  plugin.app.workspace.activeEditor = null;
  assert.equal(plugin.resolveFromDomTarget(dom, {}), null);
});

test("Reading view prefers the original absolute data-href over rewritten href", () => {
  const Plugin = require("../main.js");
  const plugin = new Plugin();
  plugin.app = {};
  const anchor = {
    classList: { contains: () => true },
    getAttribute: (name) => name === "data-href" ? "/missing/file.md" : "app://local/file.md",
  };
  const result = plugin.resolveFromDomTarget({ closest: () => anchor }, {});
  assert.equal(result.target.filePath, "/missing/file.md");
  assert.equal(result.target.exists, false);
});

test("detaching restores only the window.open handler installed by this plugin", () => {
  const Plugin = require("../main.js");
  const plugin = new Plugin();
  plugin.windowCleanups = new Map();
  const original = () => {};
  const win = { open: original, document: new EventTarget() };
  plugin.attachToWindow(win);
  assert.notEqual(win.open, original);
  plugin.detachFromWindow(win);
  assert.equal(win.open, original);
  plugin.attachToWindow(win);
  const other = () => {};
  win.open = other;
  plugin.onunload();
  assert.equal(win.open, other);
  assert.equal(plugin.windowCleanups.size, 0);
});
