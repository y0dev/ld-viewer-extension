/**
 * Studio webview UI. Vanilla DOM (no framework) to keep the bundle small.
 *
 * Editing is entirely local: src/core has zero vscode/Node imports, so it's
 * bundled straight into this webview and used to parse/edit/serialize a
 * local `draftText` buffer. The host is only told about it on an explicit
 * Save (see shared/messages.ts) -- nothing here auto-applies to the real
 * vscode.TextDocument on every keystroke. Undo/redo is a stack of prior
 * draftText snapshots, separate from (and in addition to) the Text view's
 * native browser textarea undo while it's focused.
 */
import { Diagnostic, LinkerScript, MemoryRegion, OutputSection, TextEdit } from "../core/model";
import { OutputSectionInput, applyTextEdits } from "../core/serializer";
import { parseLinkerScript } from "../core/parser";
import { validate } from "../core/validate";
import {
  addMemoryRegion,
  updateMemoryRegion,
  deleteMemoryRegion,
  findRegionReferences,
  addOutputSection,
  updateOutputSection,
  deleteOutputSection,
  addSharedMemoryRegion,
} from "../core/edits";
import { RegionStackHeapUsage, StackHeapField, detectStackHeap, summarizeRegionStackHeap, updateStackHeapSize } from "../core/stackHeap";
import { computeRegionOccupancy } from "../core/occupancy";
import { evalSimpleArithmetic } from "../core/expr";
import { HostElfMessage, HostMessage, WebviewMessage } from "../shared/messages";

declare function acquireVsCodeApi(): { postMessage(message: unknown): void; setState(s: unknown): void; getState(): unknown };
const vscode = acquireVsCodeApi();

function post(message: WebviewMessage): void {
  vscode.postMessage(message);
}

type ViewMode = "studio" | "text";

interface State {
  /** What's currently persisted in the vscode.TextDocument (and disk, once a save round-trips back). */
  lastSavedText: string;
  /** The local, possibly-unsaved buffer everything renders from. */
  draftText: string;
  model: LinkerScript | null;
  diagnostics: Diagnostic[];
  view: ViewMode;
}

const state: State = { lastSavedText: "", draftText: "", model: null, diagnostics: [], view: "studio" };
let undoStack: string[] = [];
let redoStack: string[] = [];
let textareaFocused = false;
let receivedFirstUpdate = false;
let pendingSave: string | null = null;
let externalConflict = false;

// Which sections are expanded in the Section Detail tree. Lives outside
// `state` since it isn't server data -- it's re-derived from the model on
// each update, but must survive across those updates.
const expandedSections = new Set<string>();

// The memory region whose stack/heap usage is shown under the region legend.
// Same reasoning as expandedSections; when unset (or the selected region is
// renamed or deleted) it falls back to the first region that hosts a
// stack/heap, then to the first region.
let selectedRegionName: string | null = null;

// The build output linked to this script (sent by the host, which can read
// files), used to count code/data in each region; null when none is linked.
let linkedElf: HostElfMessage["elf"] = null;
let linkedElfError: string | undefined;

// User-entered code & data size per region (raw text such as "32K"), stored
// by the host per script; stands in for the build until an ELF is linked.
let codeDataEstimates: Record<string, string> = {};

const root = document.getElementById("root")!;

function isDirty(): boolean {
  return state.draftText !== state.lastSavedText;
}

function reparse(): void {
  const { script, diagnostics } = parseLinkerScript(state.draftText);
  const allDiagnostics = script.needsPreprocessor ? diagnostics : [...diagnostics, ...validate(script)];
  state.model = script.needsPreprocessor ? null : script;
  state.diagnostics = allDiagnostics;
}

window.addEventListener("message", (event: MessageEvent<HostMessage>) => {
  const msg = event.data;
  if (msg.type === "estimates") {
    codeDataEstimates = msg.estimates;
    if (receivedFirstUpdate) render();
    return;
  }
  if (msg.type === "elf") {
    linkedElf = msg.elf;
    linkedElfError = msg.error;
    if (receivedFirstUpdate) render();
    return;
  }
  if (msg.type === "save-result") {
    if (pendingSave !== msg.text) return;
    pendingSave = null;
    if (msg.error) {
      render();
      showTransientError(msg.error);
    } else {
      state.lastSavedText = msg.text;
      externalConflict = false;
      render();
    }
    return;
  }
  if (msg.type !== "update") return;
  const incoming = msg.text;

  if (!receivedFirstUpdate) {
    receivedFirstUpdate = true;
    state.lastSavedText = incoming;
    state.draftText = incoming;
    reparse();
    render();
    return;
  }

  if (incoming === state.lastSavedText) return; // our own save echoing back, or a genuine no-op

  if (pendingSave === incoming) return; // wait for disk-save acknowledgement
  const wasDirty = isDirty();
  state.lastSavedText = incoming;
  if (!wasDirty) {
    state.draftText = incoming;
    undoStack = [];
    redoStack = [];
    reparse();
    const textarea = root.querySelector("textarea");
    if (textareaFocused && textarea) textarea.value = incoming;
    render();
  } else {
    externalConflict = true;
    showTransientError("This file changed on disk. Your unsaved Studio changes were kept -- Save to overwrite, or use Discard draft to load the current document.");
  }
});

function save(): void {
  // Commit a focused Studio input before Ctrl/Cmd+S reads the draft.
  if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur();
  if (!isDirty() || pendingSave !== null) return;
  if (externalConflict && !confirm("This file changed outside Studio. Overwrite it with your draft?")) return;
  pendingSave = state.draftText;
  post({ type: "save", text: state.draftText, baseText: state.lastSavedText });
  render();
}

function undo(): void {
  if (undoStack.length === 0) return;
  redoStack.push(state.draftText);
  state.draftText = undoStack.pop()!;
  reparse();
  render();
}

function redo(): void {
  if (redoStack.length === 0) return;
  undoStack.push(state.draftText);
  state.draftText = redoStack.pop()!;
  reparse();
  render();
}

window.addEventListener("keydown", (e) => {
  const mod = e.ctrlKey || e.metaKey;
  if (!mod) return;
  const key = e.key.toLowerCase();
  if (key === "s") {
    e.preventDefault();
    save();
    return;
  }
  if (textareaFocused) return; // let the browser handle native undo/redo inside the Text view
  if (key === "z" && !e.shiftKey) {
    e.preventDefault();
    undo();
  } else if ((key === "z" && e.shiftKey) || key === "y") {
    e.preventDefault();
    redo();
  }
});

/** Applies a core edit function to the current model and commits the result as one undo checkpoint. Shows a transient error (from EditError or otherwise) instead of throwing. */
function applyLocalEdit(compute: (script: LinkerScript) => TextEdit[]): void {
  if (!state.model) return;
  try {
    const edits = compute(state.model);
    if (edits.length === 0) return;
    const nextText = applyTextEdits(state.draftText, edits);
    undoStack.push(state.draftText);
    redoStack = [];
    state.draftText = nextText;
    reparse();
    render();
  } catch (e) {
    showTransientError(e instanceof Error ? e.message : String(e));
  }
}

function showTransientError(message: string): void {
  const banner = el("div", "error-banner", message);
  root.prepend(banner);
  setTimeout(() => banner.remove(), 6000);
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

function icon(name: string): HTMLElement {
  return el("i", `codicon codicon-${name}`);
}

function iconButton(name: string, label: string, extraClass?: string): HTMLButtonElement {
  const btn = el("button", "icon-btn" + (extraClass ? ` ${extraClass}` : ""));
  btn.append(icon(name));
  btn.append(el("span", "icon-btn-label", label));
  btn.setAttribute("aria-label", label);
  return btn;
}

function render(): void {
  // While the Text view's textarea has focus, skip re-rendering entirely --
  // render() rebuilds the DOM from scratch, which would otherwise blow away
  // in-progress typing (and the browser's native undo history for it).
  if (textareaFocused) return;
  root.replaceChildren();

  const page = el("div", "page");

  const header = el("div", "page-header");
  const headerText = el("div");
  headerText.append(el("h1", "page-title", "Linker Script"));
  headerText.append(
    el(
      "p",
      "page-subtitle",
      "Controls where the sections of an executable are placed in memory. Define memory regions below, then choose which region each section lives in.",
    ),
  );
  header.append(headerText);
  header.append(renderToolbarActions());
  page.append(header);

  const tabs = el("div", "tabs");
  const studioTab = el("button", "tab" + (state.view === "studio" ? " active" : ""), "Studio");
  const textTab = el("button", "tab" + (state.view === "text" ? " active" : ""), "Text");
  studioTab.disabled = state.model === null;
  studioTab.onclick = () => {
    state.view = "studio";
    render();
  };
  textTab.onclick = () => {
    state.view = "text";
    render();
  };
  tabs.append(studioTab, textTab);
  page.append(tabs);

  if (state.model === null) {
    const notice = el("div", "notice", diagnosticsSummary(state.diagnostics) || "This file could not be parsed as a linker script.");
    page.append(notice);
    page.append(renderTextView());
    root.append(page);
    return;
  }

  if (state.view === "studio") {
    page.append(renderStudioView(state.model));
  } else {
    page.append(renderTextView());
  }

  if (state.diagnostics.length > 0) {
    page.append(renderDiagnostics(state.diagnostics));
  }

  root.append(page);
  root.append(renderStatusBar(state.model, state.diagnostics));
}

function renderToolbarActions(): HTMLElement {
  const toolbar = el("div", "toolbar-actions");

  const undoBtn = iconButton("discard", "Undo", "toolbar-btn") as HTMLButtonElement;
  undoBtn.disabled = undoStack.length === 0;
  undoBtn.onclick = undo;

  const redoBtn = iconButton("redo", "Redo", "toolbar-btn") as HTMLButtonElement;
  redoBtn.disabled = redoStack.length === 0;
  redoBtn.onclick = redo;

  const dirty = isDirty();
  const saveBtn = el("button", "action-btn" + (dirty ? " action-btn-primary" : ""), dirty ? "Save ●" : "Save") as HTMLButtonElement;
  saveBtn.disabled = !dirty || pendingSave !== null;
  if (pendingSave !== null) saveBtn.textContent = "Saving…";
  saveBtn.title = "Save (Ctrl+S)";
  saveBtn.onclick = save;

  const discardBtn = el("button", "action-btn", "Discard draft");
  discardBtn.disabled = !dirty || pendingSave !== null;
  discardBtn.onclick = () => {
    if (!confirm("Discard your unsaved Studio draft and load the current document?")) return;
    state.draftText = state.lastSavedText;
    undoStack = [];
    redoStack = [];
    externalConflict = false;
    reparse();
    render();
  };
  toolbar.append(undoBtn, redoBtn, discardBtn, saveBtn);
  return toolbar;
}

function diagnosticsSummary(diagnostics: Diagnostic[]): string {
  return diagnostics.map((d) => d.message).join(" ");
}

function renderDiagnostics(diagnostics: Diagnostic[]): HTMLElement {
  const container = el("div", "diagnostics");
  container.append(el("h3", "diagnostics-title", `Diagnostics (${diagnostics.length})`));
  const list = el("ul");
  for (const d of diagnostics) {
    const item = el("li", `diagnostic ${d.severity}`);
    item.append(icon(d.severity === "error" ? "error" : "warning"));
    item.append(el("span", undefined, d.message));
    list.append(item);
  }
  container.append(list);
  return container;
}

function renderTextView(): HTMLElement {
  const wrap = el("div", "text-view");
  const textarea = el("textarea", "text-editor") as HTMLTextAreaElement;
  textarea.value = state.draftText;
  textarea.spellcheck = false;
  textarea.setAttribute("aria-label", "Linker script source");

  let textBeforeFocus = state.draftText;
  textarea.onfocus = () => {
    textareaFocused = true;
    textBeforeFocus = state.draftText;
  };
  textarea.oninput = () => {
    // Keep the model/diagnostics in sync without touching the DOM (see the
    // textareaFocused guard in render()), so Save and view-switching always
    // see the latest text even mid-typing.
    state.draftText = textarea.value;
    reparse();
  };
  textarea.onblur = () => {
    textareaFocused = false;
    if (state.draftText !== textBeforeFocus) {
      undoStack.push(textBeforeFocus);
      redoStack = [];
    }
    render();
  };
  wrap.append(textarea);
  return wrap;
}

function renderStatusBar(model: LinkerScript, diagnostics: Diagnostic[]): HTMLElement {
  const bar = el("div", "status-bar");
  const regionCount = model.memory?.regions.length ?? 0;
  const sectionCount = model.sections?.sections.length ?? 0;
  const errorCount = diagnostics.filter((d) => d.severity === "error").length;
  const warningCount = diagnostics.filter((d) => d.severity === "warning").length;

  bar.append(el("span", undefined, `${regionCount} memory region${regionCount === 1 ? "" : "s"}`));
  bar.append(el("span", undefined, `${sectionCount} section${sectionCount === 1 ? "" : "s"}`));

  const statusText = errorCount > 0 ? `${errorCount} error${errorCount === 1 ? "" : "s"}` : warningCount > 0 ? `${warningCount} warning${warningCount === 1 ? "" : "s"}` : "no problems";
  const statusSpan = el("span", errorCount > 0 ? "status-error" : warningCount > 0 ? "status-warning" : undefined, statusText);
  bar.append(statusSpan);

  if (isDirty()) bar.append(el("span", "status-dirty", "Unsaved changes"));

  return bar;
}

function renderStudioView(model: LinkerScript): HTMLElement {
  const wrap = el("div", "studio-view");
  wrap.append(renderSummary(model));
  wrap.append(renderMemorySection(model));
  wrap.append(renderStackHeapSection(model));
  wrap.append(renderSectionsSection(model));
  return wrap;
}

function renderSummary(model: LinkerScript): HTMLElement {
  const box = el("div", "summary");
  if (model.entry) box.append(el("span", "chip", `ENTRY(${model.entry.symbol})`));
  if (model.outputFormat) box.append(el("span", "chip", `OUTPUT_FORMAT(${model.outputFormat.args.join(", ")})`));
  if (model.outputArch) box.append(el("span", "chip", `OUTPUT_ARCH(${model.outputArch.arch})`));
  for (const inc of model.includes) box.append(el("span", "chip", `INCLUDE "${inc.path}"`));
  return box;
}

function regionRange(model: LinkerScript): { min: number; max: number } | null {
  const regions = model.memory?.regions ?? [];
  const numeric = regions.filter((r) => r.origin.value !== undefined && r.length.value !== undefined);
  if (numeric.length === 0) return null;
  const min = Math.min(...numeric.map((r) => r.origin.value!));
  const max = Math.max(...numeric.map((r) => r.origin.value! + r.length.value!));
  return { min, max: max > min ? max : min + 1 };
}

function formatHex(n: number): string {
  return "0x" + Math.trunc(n).toString(16).toUpperCase().padStart(8, "0");
}

/** "16,384 (16.0 KB)" style human-readable size, mirroring the sibling binary-structure-inspector's Sections view. */
function formatSize(bytes: number): string {
  const count = bytes.toLocaleString();
  if (bytes < 1024) return `${count} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }
  return `${count} (${value.toFixed(1)} ${units[unitIndex]})`;
}

// Cycled per region so adjacent segments in the memory bar stay visually
// distinguishable. Pulled from VS Code's own charts.* theme colors, which
// keeps the bar legible whether a light, dark, or high-contrast theme is
// active -- rather than fixed hexes chosen against one theme.
const REGION_PALETTE = [
  "var(--vscode-charts-blue, #3794ff)",
  "var(--vscode-charts-green, #89d185)",
  "var(--vscode-charts-purple, #b180d7)",
  "var(--vscode-charts-orange, #d19a66)",
  "var(--vscode-charts-yellow, #cca700)",
  "var(--vscode-charts-red, #f14c4c)",
];

function renderMemorySection(model: LinkerScript): HTMLElement {
  const section = el("div", "section");
  section.append(el("h2", "section-title", "Available Memory Regions"));
  section.append(el("p", "section-subtitle", "Define and edit the memory regions. Each memory region has a name, base address, length, and attribute flags."));

  if (!model.memory) {
    section.append(el("p", "muted", "This script has no MEMORY block."));
    return section;
  }

  const range = regionRange(model);
  if (range) {
    const bar = el("div", "memory-bar");
    bar.setAttribute("aria-label", "Memory address map; region details are listed below");
    for (const [index, r] of model.memory.regions.entries()) {
      if (r.origin.value === undefined || r.length.value === undefined || r.length.value <= 0) continue;
      const seg = el("div", "memory-bar-segment");
      seg.style.left = `${((r.origin.value - range.min) / (range.max - range.min)) * 100}%`;
      seg.style.width = `${(r.length.value / (range.max - range.min)) * 100}%`;
      seg.style.background = REGION_PALETTE[index % REGION_PALETTE.length];
      seg.title = `${r.name}: ${formatHex(r.origin.value)} · ${formatSize(r.length.value)}`;
      bar.append(seg);
    }
    section.append(bar);
  }

  // Labels stay outside the address scale so small and zero-size regions
  // remain readable even alongside multi-gigabyte DDR regions.
  const regions = model.memory.regions;
  if (!regions.some((r) => r.name === selectedRegionName)) {
    const used = regions.find((r) => {
      const usage = summarizeRegionStackHeap(model, r.name);
      return usage.stack.length + usage.heap.length > 0;
    });
    selectedRegionName = (used ?? regions[0])?.name ?? null;
  }
  let usagePanel = renderRegionUsage(model, selectedRegionName);
  const legendItems: HTMLElement[] = [];

  const legend = el("div", "memory-region-legend");
  for (const [index, r] of model.memory.regions.entries()) {
    const item = el("button", "memory-region-key");
    legendItems.push(item);
    item.classList.toggle("selected", r.name === selectedRegionName);
    item.setAttribute("aria-pressed", String(r.name === selectedRegionName));
    const swatch = el("span", "region-swatch");
    swatch.style.background = REGION_PALETTE[index % REGION_PALETTE.length];
    swatch.setAttribute("aria-hidden", "true");
    const details = el("span", "memory-region-key-details");
    details.append(el("span", "mono memory-region-key-name", r.name));
    details.append(el("span", "memory-region-key-size", r.length.value !== undefined ? formatSize(r.length.value) : r.length.raw));
    item.append(swatch, details);
    item.title = `${r.name} · origin ${r.origin.raw} · size ${r.length.raw}`;
    item.onclick = () => {
      selectedRegionName = r.name;
      legendItems.forEach((other, i) => {
        const isSelected = i === index;
        other.classList.toggle("selected", isSelected);
        other.setAttribute("aria-pressed", String(isSelected));
      });
      const next = renderRegionUsage(model, r.name);
      usagePanel.replaceWith(next);
      usagePanel = next;
      const input = section.querySelectorAll<HTMLInputElement>(".memory-table tbody tr input")[index * 4];
      input?.focus();
      input?.select();
    };
    legend.append(item);
  }
  section.append(legend);
  section.append(usagePanel);

  const table = el("table", "memory-table");
  const thead = el("thead");
  const headRow = el("tr");
  for (const h of ["Name", "Attrs", "Base Address", "Size", "End", ""]) headRow.append(el("th", undefined, h));
  thead.append(headRow);
  table.append(thead);

  const tbody = el("tbody");
  for (const region of model.memory.regions) {
    tbody.append(renderMemoryRow(region));
  }
  table.append(tbody);
  section.append(table);

  const buttonRow = el("div", "action-row");
  const addBtn = el("button", "action-btn action-btn-primary", "+ Add memory region");
  const addSharedBtn = el("button", "action-btn", "+ Add shared memory");
  addBtn.onclick = () => {
    buttonRow.remove();
    section.append(renderMemoryAddForm(section, buttonRow));
  };
  addSharedBtn.onclick = () => {
    buttonRow.remove();
    section.append(renderSharedMemoryAddForm(section, buttonRow, model));
  };
  buttonRow.append(addBtn, addSharedBtn);
  section.append(buttonRow);

  return section;
}

function formatPercent(bytes: number, size: number | undefined): string {
  if (!size || size <= 0) return "";
  const pct = (bytes / size) * 100;
  return ` · ${pct > 0 && pct < 0.01 ? "<0.01" : pct < 1 ? pct.toFixed(2) : pct.toFixed(1)}%`;
}

/** Usage bar for one region: segments in order, with "used / size" overlaid. */
function renderUsageBar(parts: [string, number, string][], used: number, size: number): HTMLElement {
  const bar = el("div", "stack-heap-bar region-usage-bar");
  bar.setAttribute("aria-label", `${formatSize(used)} of ${formatSize(size)} used`);
  for (const [label, bytes, color] of parts) {
    if (bytes <= 0) continue;
    const seg = el("div", "stack-heap-segment");
    // Clamped so an over-committed region still renders as a full bar.
    seg.style.width = `${Math.min(100, (bytes / size) * 100)}%`;
    seg.style.background = color;
    seg.title = `${label}: ${formatSize(bytes)}${formatPercent(bytes, size)}`;
    bar.append(seg);
  }
  // Overlaid on the whole bar rather than a segment: the used portion can be a sliver of a multi-GB region.
  bar.append(el("span", "region-usage-label mono", `${used.toLocaleString()} B / ${size.toLocaleString()} B${formatPercent(used, size)}`));
  return bar;
}

function renderUsageList(rows: [string, string][]): HTMLElement {
  const list = el("dl", "region-usage-list");
  for (const [term, value] of rows) list.append(el("dt", undefined, term), el("dd", "mono", value));
  return list;
}

/** Code & data size the user expects in a region, used for headroom until a build's ELF is linked. */
function renderEstimateField(regionName: string): HTMLElement {
  const wrap = el("div", "region-usage-estimate");
  const label = `Code & data estimate for ${regionName}`;
  wrap.append(el("span", "region-usage-estimate-label", "Code & data estimate"));
  const input = el("input", "cell-input hex-input mono") as HTMLInputElement;
  input.value = codeDataEstimates[regionName] ?? "";
  input.placeholder = "e.g. 32K";
  input.setAttribute("aria-label", label);
  input.onchange = () => {
    const value = input.value.trim();
    if (value && evalSimpleArithmetic(value) === undefined) {
      showTransientError(`"${value}" isn't a size. Use a number such as 32K, 0x8000 or 4096.`);
      input.value = codeDataEstimates[regionName] ?? "";
      return;
    }
    if (value) codeDataEstimates[regionName] = value;
    else delete codeDataEstimates[regionName];
    post({ type: "set-estimate", region: regionName, value });
    render();
  };
  wrap.append(input);
  wrap.append(el("span", "muted", "Your expected .text, .rodata, .data and .bss in this region, e.g. from a similar project's map file. Saved with this workspace, not in the script; a linked ELF replaces it."));
  return wrap;
}

/** Which build output the code/data figures come from, with buttons to link, change or unlink it. */
function renderElfControls(hasEstimate = false): HTMLElement {
  const row = el("div", "region-usage-elf");
  if (linkedElf) {
    const built = new Date(linkedElf.mtime).toLocaleString();
    const label = el("span", "muted", `Code & data from `);
    label.append(el("span", "mono", linkedElf.fileName), document.createTextNode(` · built ${built}`));
    label.title = linkedElf.path;
    row.append(label);
  } else if (linkedElfError) {
    row.append(el("span", "status-error", linkedElfError));
  } else if (hasEstimate) {
    row.append(el("span", "muted", "Link the ELF this script builds for exact code & data sizes."));
  } else {
    row.append(el("span", "muted", "Code and data aren't counted here: their sizes come from the build. Link the ELF this script builds to see how much more stack or heap fits."));
  }
  const choose = el("button", "action-btn", linkedElf || linkedElfError ? "Change ELF…" : "Link build ELF…");
  choose.onclick = () => post({ type: "choose-elf" });
  row.append(choose);
  if (linkedElf || linkedElfError) {
    const clear = el("button", "action-btn", "Unlink");
    clear.onclick = () => post({ type: "clear-elf" });
    row.append(clear);
  }
  return row;
}

/** Stack/heap reserved in the selected region -- plus the build's code and data when an ELF is linked -- against that region's size, and how much more stack/heap still fits. */
function renderRegionUsage(model: LinkerScript, regionName: string | null): HTMLElement {
  const panel = el("div", "region-usage");
  if (!regionName) return panel;
  const usage: RegionStackHeapUsage = summarizeRegionStackHeap(model, regionName);
  const occupancy = linkedElf ? computeRegionOccupancy(model, regionName, linkedElf.sections) : undefined;
  const hasStackHeap = usage.stack.length > 0 || usage.heap.length > 0;

  const hasEstimate = !occupancy && hasStackHeap && codeDataEstimates[regionName] !== undefined;
  panel.append(el("h3", "region-usage-title", occupancy || hasEstimate ? `Memory usage in ${regionName}` : `Stack & heap in ${regionName}`));

  if (occupancy) {
    const { regionSize: size, codeDataBytes, scriptStackBytes, scriptHeapBytes, headroom } = occupancy;
    const used = size - headroom;
    const padding = used - codeDataBytes - scriptStackBytes - scriptHeapBytes;
    panel.append(renderUsageBar([
      ["Code & data", codeDataBytes, REGION_PALETTE[2]],
      ["Stack", scriptStackBytes, REGION_PALETTE[0]],
      ["Heap", scriptHeapBytes, REGION_PALETTE[1]],
    ], used, size));

    const rows: [string, string][] = [];
    rows.push(["Code & data", `${formatSize(codeDataBytes)}${formatPercent(codeDataBytes, size)}`]);
    if (usage.stack.length > 0 || scriptStackBytes > 0) rows.push([usage.stack.length > 1 ? `Stack (${usage.stack.length} stacks)` : "Stack", `${formatSize(scriptStackBytes)}${formatPercent(scriptStackBytes, size)}`]);
    if (usage.heap.length > 0 || scriptHeapBytes > 0) rows.push([usage.heap.length > 1 ? `Heap (${usage.heap.length} heaps)` : "Heap", `${formatSize(scriptHeapBytes)}${formatPercent(scriptHeapBytes, size)}`]);
    if (padding > 0) rows.push(["Alignment & gaps", formatSize(padding)]);
    rows.push(["Total used", `${formatSize(used)}${formatPercent(used, size)}`]);
    rows.push(["Region size", formatSize(size)]);
    rows.push([headroom < 0 ? "Over by" : "Free for stack/heap", formatSize(Math.abs(headroom))]);
    panel.append(renderUsageList(rows));

    if (headroom < 0) {
      panel.append(el("p", "status-error", `Code, data, stack and heap need ${formatSize(-headroom)} more than ${regionName} holds.`));
    } else if (hasStackHeap) {
      panel.append(el("p", "region-usage-headroom", `Up to ${formatSize(headroom)} more can go to stack and/or heap in ${regionName} (shared between them; later sections' alignment may take a little of it).`));
    }
    if (occupancy.draftDiffersFromBuild) {
      panel.append(el("p", "muted", "Stack/heap sizes differ from the linked build; figures are adjusted for your edits. Rebuild to confirm."));
    }
    if (usage.hasUnknownSize) {
      panel.append(el("p", "muted", "Some stack/heap sizes are not plain numbers, so these figures are approximate."));
    }
    panel.append(renderElfControls());
    return panel;
  }

  if (!hasStackHeap) {
    panel.append(el("p", "muted", `No .stack or .heap section is placed in ${regionName}.`));
    if (linkedElf && !occupancy) panel.append(el("p", "muted", `${regionName}'s origin or length isn't a plain number, so the build's usage can't be placed in it.`));
    panel.append(renderElfControls());
    return panel;
  }

  const estimate = codeDataEstimates[regionName] !== undefined ? evalSimpleArithmetic(codeDataEstimates[regionName]) : undefined;
  const codeData = estimate ?? 0;
  const used = codeData + usage.stackBytes + usage.heapBytes;
  const size = usage.regionSize;
  if (size !== undefined && size > 0) {
    panel.append(renderUsageBar([
      ["Code & data (estimate)", codeData, REGION_PALETTE[2]],
      ["Stack", usage.stackBytes, REGION_PALETTE[0]],
      ["Heap", usage.heapBytes, REGION_PALETTE[1]],
    ], used, size));
  }

  const rows: [string, string][] = [];
  if (estimate !== undefined) rows.push(["Code & data (estimate)", `${formatSize(codeData)}${formatPercent(codeData, size)}`]);
  if (usage.stack.length > 0) rows.push([usage.stack.length > 1 ? `Stack (${usage.stack.length} stacks)` : "Stack", `${formatSize(usage.stackBytes)}${formatPercent(usage.stackBytes, size)}`]);
  if (usage.heap.length > 0) rows.push([usage.heap.length > 1 ? `Heap (${usage.heap.length} heaps)` : "Heap", `${formatSize(usage.heapBytes)}${formatPercent(usage.heapBytes, size)}`]);
  rows.push(["Total used", `${formatSize(used)}${formatPercent(used, size)}`]);
  if (size !== undefined) {
    rows.push(["Region size", formatSize(size)]);
    rows.push([used > size ? "Over by" : estimate !== undefined ? "Free for stack/heap (est.)" : "Remaining (excl. code & data)", formatSize(Math.abs(size - used))]);
  }
  panel.append(renderUsageList(rows));
  panel.append(renderEstimateField(regionName));

  if (size !== undefined && estimate !== undefined && used <= size) {
    panel.append(el("p", "region-usage-headroom", `About ${formatSize(size - used)} more can go to stack and/or heap in ${regionName}, based on your code & data estimate (alignment padding isn't counted).`));
  }
  if (usage.hasUnknownSize) {
    panel.append(el("p", "muted", "Some stack/heap sizes are not plain numbers, so the totals above are a lower bound."));
  }
  if (size !== undefined && used > size) {
    panel.append(el("p", "status-error", estimate !== undefined
      ? `Your code & data estimate plus stack and heap is more than ${regionName} can hold.`
      : `Stack and heap reserve more than ${regionName} can hold.`));
  }
  panel.append(renderElfControls(estimate !== undefined));
  return panel;
}

/** Reads all four fields live from the row's own inputs and commits the full row as one local edit, keyed by the name the row was rendered with -- safe even if the name field itself was just edited (see applyLocalEdit). */
function renderMemoryRow(r: MemoryRegion): HTMLElement {
  const originalName = r.name;
  const row = el("tr", "editable-row");

  const nameInput = el("input", "cell-input mono") as HTMLInputElement;
  nameInput.value = r.name;
  nameInput.setAttribute("aria-label", `Memory region ${r.name} name`);
  const attrsInput = el("input", "cell-input mono") as HTMLInputElement;
  attrsInput.value = r.attributes;
  attrsInput.placeholder = "rwx";
  const originInput = el("input", "cell-input hex-input-narrow mono") as HTMLInputElement;
  originInput.value = r.origin.raw;
  originInput.setAttribute("aria-label", `Memory region ${r.name} origin`);
  const lengthInput = el("input", "cell-input hex-input mono") as HTMLInputElement;
  lengthInput.value = r.length.raw;
  lengthInput.setAttribute("aria-label", `Memory region ${r.name} length`);

  const commit = () => {
    applyLocalEdit((s) =>
      updateMemoryRegion(s, originalName, {
        name: nameInput.value.trim(),
        attributes: attrsInput.value.trim(),
        origin: originInput.value.trim(),
        length: lengthInput.value.trim(),
      }),
    );
  };
  for (const input of [nameInput, attrsInput, originInput]) {
    input.onchange = commit;
    const cell = el("td");
    cell.append(input);
    row.append(cell);
  }

  lengthInput.onchange = commit;
  if (r.length.value !== undefined) lengthInput.title = formatSize(r.length.value);
  const lengthCell = el("td");
  lengthCell.append(lengthInput);
  row.append(lengthCell);

  const endCell = el(
    "td",
    "mono end-cell",
    r.origin.value !== undefined && r.length.value !== undefined ? formatHex(r.origin.value + r.length.value) : "",
  );
  row.append(endCell);

  const actionsCell = el("td", "actions");
  const deleteBtn = iconButton("trash", "Delete", "danger");
  deleteBtn.onclick = () => {
    const refs = state.model ? findRegionReferences(state.model, originalName) : [];
    if (refs.length > 0 && !confirm(`Memory region "${originalName}" is referenced by section(s) ${refs.join(", ")}. Delete it anyway?`)) return;
    applyLocalEdit((s) => deleteMemoryRegion(s, originalName));
  };
  actionsCell.append(deleteBtn);
  row.append(actionsCell);

  return row;
}

function renderMemoryAddForm(section: HTMLElement, buttonRow: HTMLElement): HTMLElement {
  const form = el("div", "add-form");
  const nameInput = el("input") as HTMLInputElement;
  nameInput.placeholder = "name";
  const attrsInput = el("input") as HTMLInputElement;
  attrsInput.placeholder = "rwx";
  const originInput = el("input") as HTMLInputElement;
  originInput.placeholder = "ORIGIN (e.g. 0x1000)";
  const lengthInput = el("input") as HTMLInputElement;
  lengthInput.placeholder = "LENGTH (e.g. 0x1000)";

  const saveBtn = el("button", "action-btn action-btn-primary", "Add");
  saveBtn.onclick = () => {
    if (!nameInput.value.trim()) return;
    applyLocalEdit((s) =>
      addMemoryRegion(s, {
        name: nameInput.value.trim(),
        attributes: attrsInput.value.trim(),
        origin: originInput.value.trim() || "0x0",
        length: lengthInput.value.trim() || "0x0",
      }),
    );
    form.remove();
    section.append(buttonRow);
  };
  const cancelBtn = el("button", "action-btn", "Cancel");
  cancelBtn.onclick = () => {
    form.remove();
    section.append(buttonRow);
  };

  form.append(nameInput, attrsInput, originInput, lengthInput, saveBtn, cancelBtn);
  return form;
}

function renderSharedMemoryAddForm(section: HTMLElement, buttonRow: HTMLElement, model: LinkerScript): HTMLElement {
  const form = el("div", "add-form shared-memory-form");

  const help = el(
    "p",
    "form-help",
    "Reserves a whole region for cross-core use: adds the region plus a (NOLOAD) section with __<name>_start/_end symbols spanning it. No input-section patterns, so nothing gets linked into it.",
  );

  const nameInput = el("input") as HTMLInputElement;
  nameInput.placeholder = "region name";
  nameInput.value = "shared_memory";
  const attrsInput = el("input") as HTMLInputElement;
  attrsInput.placeholder = "rw";
  attrsInput.value = "rw";
  const originInput = el("input") as HTMLInputElement;
  originInput.placeholder = "ORIGIN (e.g. 0x30000000)";
  const lengthInput = el("input") as HTMLInputElement;
  lengthInput.placeholder = "LENGTH (e.g. 0x10000)";
  const sectionNameInput = el("input") as HTMLInputElement;
  sectionNameInput.placeholder = "section name (optional)";

  const fieldsRow = el("div", "add-form-fields");
  fieldsRow.append(nameInput, attrsInput, originInput, lengthInput, sectionNameInput);

  const saveBtn = el("button", "action-btn action-btn-primary", "Add");
  saveBtn.onclick = () => {
    const regionName = nameInput.value.trim();
    if (!regionName) return;
    if (!model.sections) {
      showTransientError("This script has no SECTIONS block, so only the memory region will be added (no reserved section).");
    }
    applyLocalEdit((s) =>
      addSharedMemoryRegion(s, {
        regionName,
        attributes: attrsInput.value.trim() || "rw",
        origin: originInput.value.trim() || "0x0",
        length: lengthInput.value.trim() || "0x1000",
        sectionName: sectionNameInput.value.trim() || undefined,
      }),
    );
    form.remove();
    section.append(buttonRow);
  };
  const cancelBtn = el("button", "action-btn", "Cancel");
  cancelBtn.onclick = () => {
    form.remove();
    section.append(buttonRow);
  };

  const actionsRow = el("div", "add-form-actions");
  actionsRow.append(saveBtn, cancelBtn);

  form.append(help, fieldsRow, actionsRow);
  return form;
}

function renderStackHeapSection(model: LinkerScript): HTMLElement {
  const section = el("div", "section");
  section.append(el("h2", "section-title", "Stack & Heap"));
  section.append(
    el(
      "p",
      "section-subtitle",
      "The stack and heap reservation sizes, however this script defines them: a top-level symbol with a DEFINED() override (Xilinx Vitis/SDK-style), or a size literal directly inside the .stack/.heap section body (SoftConsole/PolarFire SoC-style). Multiple stacks (per ARM exception level, per PolarFire SoC hart, etc.) each get their own field.",
    ),
  );

  const { stack, heap } = detectStackHeap(model);

  if (stack.length === 0 && heap.length === 0) {
    section.append(el("p", "muted", "No stack/heap size convention was detected in this script -- edit it via the Text view instead."));
    return section;
  }

  const allFields = [...heap, ...stack];
  if (allFields.some((f) => f.currentValueNumeric !== undefined)) {
    section.append(renderStackHeapBar(allFields));
  }

  const grid = el("div", "stack-heap-grid");
  for (const f of heap) grid.append(renderStackHeapField(heap.length === 1 ? "Heap Size" : f.label, f));
  for (const f of stack) grid.append(renderStackHeapField(stack.length === 1 ? "Stack Size" : f.label, f));
  section.append(grid);

  return section;
}

// Reuses the memory bar's per-segment color cycling so N stack/heap fields
// (e.g. PolarFire SoC's five per-hart stacks) stay visually distinguishable
// instead of running out of the two hardcoded colors a fixed stack-vs-heap
// bar had room for.
function renderStackHeapBar(fields: StackHeapField[]): HTMLElement {
  const bar = el("div", "stack-heap-bar");
  const withValues = fields.filter((f) => (f.currentValueNumeric ?? 0) > 0);
  const total = withValues.reduce((sum, f) => sum + f.currentValueNumeric!, 0);
  if (total <= 0) return bar;

  let colorIndex = 0;
  for (const f of withValues) {
    const seg = el("div", "stack-heap-segment");
    const value = f.currentValueNumeric!;
    seg.style.width = `${(value / total) * 100}%`;
    seg.style.background = REGION_PALETTE[colorIndex % REGION_PALETTE.length];
    colorIndex++;
    seg.title = `${f.label}: ${formatSize(value)}`;
    seg.append(el("span", "memory-bar-label", `${f.label} · ${formatSize(value)}`));
    bar.append(seg);
  }
  return bar;
}

function renderStackHeapField(label: string, field: StackHeapField): HTMLElement {
  const wrap = el("div", "stack-heap-field");
  wrap.append(el("div", "stack-heap-label", label));

  const input = el("input", "cell-input hex-input mono") as HTMLInputElement;
  input.value = field.currentValueRaw;
  input.setAttribute("aria-label", label);
  input.onchange = () => applyLocalEdit((s) => updateStackHeapSize(s, field, input.value.trim()));
  wrap.append(input);

  const meta: string[] = [];
  if (field.currentValueNumeric !== undefined) meta.push(formatSize(field.currentValueNumeric));
  if (field.regionName) meta.push(`in ${field.regionName}`);
  if (field.prefix) meta.push(`overridable via ${field.symbolName ?? "DEFINED()"}`);
  if (meta.length > 0) wrap.append(el("p", "stack-heap-meta", meta.join(" · ")));

  return wrap;
}

function sectionToInput(s: OutputSection, overrides: { vmaRegion: string | undefined }): OutputSectionInput {
  return {
    name: s.name,
    address: s.address?.raw,
    body: s.body,
    vmaRegion: overrides.vmaRegion,
    lmaRegion: s.placement.lmaRegion,
    lmaAddress: s.placement.lmaAddress?.raw,
  };
}

function renderSectionRegionMappingTable(model: LinkerScript, sections: OutputSection[]): HTMLElement {
  const wrap = el("div", "mapping-table-wrap");
  wrap.append(el("h3", "subsection-title", "Section to Memory Region Mapping"));
  wrap.append(el("p", "section-subtitle", "A list of linker sections and their associated memory regions."));

  const table = el("table", "mapping-table");
  const thead = el("thead");
  const headRow = el("tr");
  headRow.append(el("th", undefined, "Section"), el("th", undefined, "Memory Region"));
  thead.append(headRow);
  table.append(thead);

  const tbody = el("tbody");
  const regionNames = model.memory?.regions.map((r) => r.name) ?? [];
  for (const s of sections) {
    const row = el("tr");
    row.append(el("td", "mono", s.name));

    const cell = el("td");
    const select = el("select", "region-select") as HTMLSelectElement;
    const noneOption = el("option", undefined, "(unplaced)") as HTMLOptionElement;
    noneOption.value = "";
    select.append(noneOption);
    for (const name of regionNames) {
      const opt = el("option", undefined, name) as HTMLOptionElement;
      opt.value = name;
      if (name === s.placement.vmaRegion) opt.selected = true;
      select.append(opt);
    }
    if (!s.placement.vmaRegion) noneOption.selected = true;
    select.onchange = () => {
      applyLocalEdit((script) => updateOutputSection(script, s.name, sectionToInput(s, { vmaRegion: select.value || undefined })));
    };
    cell.append(select);
    row.append(cell);
    tbody.append(row);
  }
  table.append(tbody);
  wrap.append(table);

  return wrap;
}

function renderSectionsSection(model: LinkerScript): HTMLElement {
  const section = el("div", "section");
  section.append(el("h2", "section-title", "Output Sections"));
  section.append(el("p", "section-subtitle", "The sections that make up the linked output, in link order, and where each one is placed."));

  if (!model.sections) {
    section.append(el("p", "muted", "This script has no SECTIONS block."));
    return section;
  }

  section.append(renderSectionRegionMappingTable(model, model.sections.sections));

  const detailHeader = el("div", "detail-header");
  detailHeader.append(el("h3", "subsection-title", "Section Detail"));
  const expandAllBtn = el("button", "action-btn action-btn-small", "Expand all");
  const collapseAllBtn = el("button", "action-btn action-btn-small", "Collapse all");
  expandAllBtn.onclick = () => {
    for (const s of model.sections!.sections) expandedSections.add(s.name);
    render();
  };
  collapseAllBtn.onclick = () => {
    expandedSections.clear();
    render();
  };
  detailHeader.append(expandAllBtn, collapseAllBtn);
  section.append(detailHeader);

  const treeHeader = el("div", "tree-header");
  treeHeader.append(el("span"), el("span", undefined, "Name"), el("span", undefined, "Placement"), el("span"));
  section.append(treeHeader);

  const tree = el("ul", "sections-tree");
  for (const s of model.sections.sections) {
    tree.append(renderSectionNode(s));
  }
  section.append(tree);

  const buttonRow = el("div", "action-row");
  const regionNames = model.memory?.regions.map((r) => r.name) ?? [];
  const addBtn = el("button", "action-btn action-btn-primary", "+ Add section");
  addBtn.onclick = () => {
    buttonRow.remove();
    section.append(renderSectionAddForm(section, buttonRow, regionNames));
  };
  buttonRow.append(addBtn);
  section.append(buttonRow);

  return section;
}

function renderSectionAddForm(section: HTMLElement, buttonRow: HTMLElement, regionNames: string[]): HTMLElement {
  const form = el("div", "add-form");
  const nameInput = el("input") as HTMLInputElement;
  nameInput.placeholder = "section name, e.g. .rodata";

  const regionSelect = el("select") as HTMLSelectElement;
  const noneOption = el("option", undefined, "(no region)") as HTMLOptionElement;
  noneOption.value = "";
  regionSelect.append(noneOption);
  for (const name of regionNames) {
    const opt = el("option", undefined, name) as HTMLOptionElement;
    opt.value = name;
    regionSelect.append(opt);
  }

  const saveBtn = el("button", "action-btn action-btn-primary", "Add");
  saveBtn.onclick = () => {
    if (!nameInput.value.trim()) return;
    applyLocalEdit((script) => addOutputSection(script, { name: nameInput.value.trim(), body: [], vmaRegion: regionSelect.value || undefined }));
    form.remove();
    section.append(buttonRow);
  };
  const cancelBtn = el("button", "action-btn", "Cancel");
  cancelBtn.onclick = () => {
    form.remove();
    section.append(buttonRow);
  };

  form.append(nameInput, regionSelect, saveBtn, cancelBtn);
  return form;
}

function renderSectionNode(s: OutputSection): HTMLElement {
  const item = el("li", "section-node");
  const header = el("div", "section-node-header");

  const hasBody = s.body.length > 0;
  const expanded = expandedSections.has(s.name);

  const chevron = el("button", "chevron-btn");
  if (hasBody) chevron.append(icon(expanded ? "chevron-down" : "chevron-right"));
  chevron.disabled = !hasBody;
  chevron.setAttribute("aria-label", expanded ? "Collapse" : "Expand");
  chevron.onclick = () => {
    if (expanded) expandedSections.delete(s.name);
    else expandedSections.add(s.name);
    render();
  };
  header.append(chevron);

  header.append(el("span", "section-name", s.name));

  const placement: string[] = [];
  if (s.placement.vmaRegion) placement.push(`> ${s.placement.vmaRegion}`);
  if (s.placement.lmaRegion) placement.push(`AT> ${s.placement.lmaRegion}`);
  header.append(el("span", "section-placement", placement.join(" ")));

  const deleteBtn = iconButton("trash", "Delete", "danger");
  deleteBtn.onclick = () => {
    if (!confirm(`Delete output section "${s.name}"?`)) return;
    applyLocalEdit((script) => deleteOutputSection(script, s.name));
  };
  header.append(deleteBtn);
  item.append(header);

  if (hasBody && expanded) {
    const bodyList = el("ul", "section-body");
    for (const stmt of s.body) {
      let text: string;
      if (stmt.kind === "input-section") {
        text = `${stmt.keep ? "KEEP(" : ""}${stmt.fileGlob}(${stmt.sectionGlobs.join(" ")})${stmt.keep ? ")" : ""}`;
      } else if (stmt.kind === "align") {
        text = stmt.raw;
      } else {
        text = `${stmt.name} ${stmt.operator} ${stmt.value.raw}`;
      }
      bodyList.append(el("li", "section-body-item", text));
    }
    item.append(bodyList);
  }

  return item;
}

post({ type: "ready" });
