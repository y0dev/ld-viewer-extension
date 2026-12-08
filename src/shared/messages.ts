/**
 * Typed postMessage protocol between the extension host and the Studio
 * webview. Pure data shapes only -- no vscode or DOM imports -- so this
 * file can be included from both tsconfig.host.json and tsconfig.webview.json.
 *
 * The protocol is intentionally thin: the webview bundles src/core (it has
 * zero vscode/Node imports, so it's safe in a browser context) and does all
 * parsing/editing locally against its own draft text buffer -- add/update/
 * delete, undo/redo, and the Studio/Text toggle are all in-webview state.
 * The host's only jobs are (1) telling the webview when the underlying
 * document changed outside of it, and (2) writing the webview's draft back
 * to the document and disk on an explicit Save, and (3) reading the build's
 * ELF output (the webview can't touch the file system) so the Studio view
 * can count code/data sizes the linker script itself can't know.
 */
import type { ElfSection } from "../core/elf";

export interface HostUpdateMessage {
  type: "update";
  /** The vscode.TextDocument's current text. */
  text: string;
}

export interface HostSaveResultMessage {
  type: "save-result";
  text: string;
  error?: string;
}

/** The ELF linked to this script for region-occupancy figures, or null when none is linked. Re-sent whenever the file is rebuilt. */
export interface HostElfMessage {
  type: "elf";
  elf: {
    path: string;
    fileName: string;
    /** Last-modified time, ms since epoch. */
    mtime: number;
    sections: ElfSection[];
  } | null;
  /** Set when the linked file couldn't be read or parsed; elf is null then. */
  error?: string;
}

/** Per-region code & data size estimates (raw text, e.g. "32K"), keyed by MEMORY region name. Used for headroom before there's a build to link. */
export interface HostEstimatesMessage {
  type: "estimates";
  estimates: Record<string, string>;
}

export type HostMessage = HostUpdateMessage | HostSaveResultMessage | HostElfMessage | HostEstimatesMessage;

export interface WebviewReadyMessage {
  type: "ready";
}

export interface WebviewSaveMessage {
  type: "save";
  text: string;
  baseText: string;
}

/** Ask the host to show a file picker for the build's ELF output. */
export interface WebviewChooseElfMessage {
  type: "choose-elf";
}

/** Forget the linked ELF. */
export interface WebviewClearElfMessage {
  type: "clear-elf";
}

/** Remember (or, with an empty value, forget) one region's code & data estimate. */
export interface WebviewSetEstimateMessage {
  type: "set-estimate";
  region: string;
  value: string;
}

export type WebviewMessage = WebviewReadyMessage | WebviewSaveMessage | WebviewChooseElfMessage | WebviewClearElfMessage | WebviewSetEstimateMessage;
