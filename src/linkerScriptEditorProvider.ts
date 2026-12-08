import { randomBytes } from "crypto";
import * as vscode from "vscode";
import { parseElf } from "./core/elf";
import { HostMessage } from "./shared/messages";

interface Session {
  document: vscode.TextDocument;
  panel: vscode.WebviewPanel;
}

/**
 * Custom text editor for .ld/.lds files. All parsing/editing happens
 * locally in the webview (it bundles src/core, which has zero vscode/Node
 * imports) against its own draft buffer -- Studio/Text toggle, undo/redo,
 * and dirty state are in-webview concerns. This provider is just a thin
 * sync layer: it tells the webview when the document changes outside of it
 * (postUpdate), and writes the webview's draft back on an explicit Save.
 */
export class LinkerScriptEditorProvider implements vscode.CustomTextEditorProvider {
  public static readonly viewType = "linkerScriptStudio.editor";
  private static readonly sessions = new Set<Session>();

  static register(context: vscode.ExtensionContext): vscode.Disposable {
    const provider = new LinkerScriptEditorProvider(context);
    return vscode.window.registerCustomEditorProvider(LinkerScriptEditorProvider.viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    });
  }

  /** Reopens the document behind whichever managed Studio panel is currently active, with VS Code's default text editor. Available as an explicit command for anyone who wants a real separate tab instead of the in-webview Text toggle. */
  static async openActiveAsText(): Promise<void> {
    for (const session of LinkerScriptEditorProvider.sessions) {
      if (session.panel.active) {
        await vscode.commands.executeCommand("vscode.openWith", session.document.uri, "default", session.panel.viewColumn);
        return;
      }
    }
  }

  constructor(private readonly context: vscode.ExtensionContext) {}

  async resolveCustomTextEditor(document: vscode.TextDocument, panel: vscode.WebviewPanel): Promise<void> {
    const session: Session = { document, panel };
    LinkerScriptEditorProvider.sessions.add(session);

    panel.webview.options = {
      enableScripts: true,
      // Must cover every directory a webview resource is served from --
      // "dist" for the bundle, "media" for the stylesheet and codicon font.
      // Too narrow a root doesn't error, it silently blocks the resource.
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "dist"), vscode.Uri.joinPath(this.context.extensionUri, "media")],
    };
    panel.webview.html = getHtml(panel.webview, this.context.extensionUri);

    const postUpdate = () => {
      postMessage(panel, { type: "update", text: document.getText() });
    };

    const changeSub = vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document.uri.toString() === document.uri.toString()) postUpdate();
    });

    const elf = new LinkedElf(this.context, document.uri, (m) => postMessage(panel, m));
    // Code & data size estimates per region, for headroom before a first
    // build. Kept in workspace state rather than the script, so the vendor
    // file is never touched.
    const estimatesKey = `linkerScriptStudio.estimates:${document.uri.toString()}`;
    const getEstimates = () => ({ ...this.context.workspaceState.get<Record<string, string>>(estimatesKey, {}) });

    let saving = false;
    const messageSub = panel.webview.onDidReceiveMessage(async (message: unknown) => {
      if (!message || typeof message !== "object" || !("type" in message)) return;
      if (message.type === "ready") {
        postUpdate();
        postMessage(panel, { type: "estimates", estimates: getEstimates() });
        await elf.restore();
        return;
      }
      if (message.type === "set-estimate" && "region" in message && typeof message.region === "string" &&
          "value" in message && typeof message.value === "string") {
        const estimates = getEstimates();
        if (message.value.trim()) estimates[message.region] = message.value.trim();
        else delete estimates[message.region];
        await this.context.workspaceState.update(estimatesKey, Object.keys(estimates).length > 0 ? estimates : undefined);
        return;
      }
      if (message.type === "choose-elf") {
        await elf.choose();
        return;
      }
      if (message.type === "clear-elf") {
        await elf.link(undefined);
        return;
      }
      if (message.type === "save" && "text" in message && typeof message.text === "string" &&
          "baseText" in message && typeof message.baseText === "string") {
        const text = message.text;
        if (saving) {
          postMessage(panel, { type: "save-result", text, error: "A save is already in progress." });
          return;
        }
        saving = true;
        try {
          if (document.getText() !== message.baseText && document.getText() !== text) throw new Error("The document changed. Review its latest content before saving again.");
          await replaceWholeDocument(document, text);
          if (!await document.save()) throw new Error("VS Code could not save the file. Your draft is still unsaved.");
          if (document.getText() !== text) throw new Error("The document changed while saving. Your draft was kept.");
          postMessage(panel, { type: "save-result", text });
        } catch (error) {
          postMessage(panel, { type: "save-result", text, error: error instanceof Error ? error.message : String(error) });
          if (document.getText() !== text) postUpdate();
        } finally {
          saving = false;
        }
      }
    });

    panel.onDidDispose(() => {
      changeSub.dispose();
      messageSub.dispose();
      elf.dispose();
      LinkerScriptEditorProvider.sessions.delete(session);
    });

    postUpdate();
  }
}

/**
 * The build output (ELF) linked to one linker script, remembered per script in
 * workspace state and re-read whenever it's rebuilt, so the Studio view can
 * count the code/data the script alone can't size.
 */
class LinkedElf {
  private watcher: vscode.Disposable | undefined;
  private reloadTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly key: string;

  constructor(private readonly context: vscode.ExtensionContext, private readonly scriptUri: vscode.Uri, private readonly post: (m: HostMessage) => void) {
    this.key = `linkerScriptStudio.elf:${scriptUri.toString()}`;
  }

  async restore(): Promise<void> {
    const stored = this.context.workspaceState.get<string>(this.key);
    await this.link(stored ? vscode.Uri.parse(stored) : undefined, false);
  }

  async choose(): Promise<void> {
    const stored = this.context.workspaceState.get<string>(this.key);
    const picked = await vscode.window.showOpenDialog({
      defaultUri: stored ? vscode.Uri.parse(stored) : vscode.Uri.joinPath(this.scriptUri, ".."),
      canSelectMany: false,
      openLabel: "Use for memory usage",
      title: "Choose the ELF this linker script builds",
      filters: { "ELF executables": ["elf", "axf", "out"], "All files": ["*"] },
    });
    if (picked?.[0]) await this.link(picked[0]);
  }

  async link(uri: vscode.Uri | undefined, persist = true): Promise<void> {
    this.disposeWatcher();
    if (persist) await this.context.workspaceState.update(this.key, uri?.toString());
    if (!uri) {
      this.post({ type: "elf", elf: null });
      return;
    }
    const fileName = uri.path.split("/").pop() ?? uri.path;
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.joinPath(uri, ".."), fileName));
    // A linker writes its output in several chunks; wait for it to settle.
    const scheduleReload = () => {
      if (this.reloadTimer) clearTimeout(this.reloadTimer);
      this.reloadTimer = setTimeout(() => void this.send(uri, fileName), 300);
    };
    this.watcher = vscode.Disposable.from(watcher, watcher.onDidChange(scheduleReload), watcher.onDidCreate(scheduleReload));
    await this.send(uri, fileName);
  }

  dispose(): void {
    this.disposeWatcher();
  }

  private disposeWatcher(): void {
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    this.reloadTimer = undefined;
    this.watcher?.dispose();
    this.watcher = undefined;
  }

  private async send(uri: vscode.Uri, fileName: string): Promise<void> {
    try {
      const [bytes, stat] = await Promise.all([vscode.workspace.fs.readFile(uri), vscode.workspace.fs.stat(uri)]);
      const { sections } = parseElf(bytes);
      this.post({ type: "elf", elf: { path: uri.fsPath, fileName, mtime: stat.mtime, sections } });
    } catch (error) {
      this.post({ type: "elf", elf: null, error: `Couldn't read ${fileName}: ${error instanceof Error ? error.message : String(error)}` });
    }
  }
}

async function replaceWholeDocument(document: vscode.TextDocument, text: string): Promise<void> {
  if (document.getText() === text) return;
  const edit = new vscode.WorkspaceEdit();
  const fullRange = new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length));
  edit.replace(document.uri, fullRange, text);
  if (!await vscode.workspace.applyEdit(edit)) throw new Error("VS Code rejected the document edit.");
}

function postMessage(panel: vscode.WebviewPanel, message: HostMessage): void {
  panel.webview.postMessage(message);
}

function getHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "dist", "webview", "main.js"));
  const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "main.css"));
  const codiconUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "codicon", "codicon.css"));
  const nonce = getNonce();
  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';" />
  <link rel="stylesheet" href="${codiconUri}" />
  <link rel="stylesheet" href="${styleUri}" />
  <title>Linker Script Studio</title>
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}

function getNonce(): string {
  return randomBytes(24).toString("hex");
}
