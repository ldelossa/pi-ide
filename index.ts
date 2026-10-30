import { readFile } from "node:fs/promises";
import { basename, resolve as resolvePath } from "node:path";
import {
	isToolCallEventType,
	SettingsManager,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { IdeClient, isPidAlive, isPortListening, listLockfiles, type Lockfile, matchesCwd } from "./client.ts";

type Selection = { startLine: number; endLine: number; text: string };
type EditorState = { filePath: string | null; cursorLine: number | null; selection: Selection | null };

const MAX_SELECTION_LINES = 100;
const WIDGET_KEY = "pi-ide";

// --- Autoconnect config & state ---
const PI_IDE_SETTINGS_KEY = "pi-ide";
const STICKY_STATE_KEY = Symbol.for("@ldelossa/pi-ide:sticky-state");

type PiIdeSettings = {
	autoconnect?: boolean;
};

type StickyState = {
	lockfile?: Lockfile;
};

// --- Settings helpers ---

function extractPiIdeSettings(settings: Record<string, unknown>): PiIdeSettings {
	const raw = settings[PI_IDE_SETTINGS_KEY];
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const obj = raw as Record<string, unknown>;
	return {
		autoconnect: typeof obj.autoconnect === "boolean" ? obj.autoconnect : undefined,
	};
}

function isAutoconnectEnabled(cwd: string): boolean {
	const manager = SettingsManager.create(cwd);
	const globalSettings = extractPiIdeSettings(manager.getGlobalSettings() as Record<string, unknown>);
	const projectSettings = extractPiIdeSettings(manager.getProjectSettings() as Record<string, unknown>);
	return projectSettings.autoconnect ?? globalSettings.autoconnect ?? true;
}

// --- Sticky state helpers ---

function getStickyState(): StickyState {
	const g = globalThis as typeof globalThis & Record<symbol, StickyState | undefined>;
	g[STICKY_STATE_KEY] ??= {};
	return g[STICKY_STATE_KEY]!;
}

function setStickyLockfile(lockfile: Lockfile): void {
	getStickyState().lockfile = lockfile;
}

function clearStickyLockfile(): void {
	delete getStickyState().lockfile;
}

function getStickyLockfile(): Lockfile | undefined {
	return getStickyState().lockfile;
}

function sameLockfile(a: Lockfile, b: Lockfile): boolean {
	return a.port === b.port && a.pid === b.pid && a.authToken === b.authToken;
}

let client: IdeClient | null = null;
let state: EditorState = { filePath: null, cursorLine: null, selection: null };
let ui: ExtensionUIContext | null = null;

function disconnectFromIde(): void {
	if (!client) return;
	clearStickyLockfile();
	const old = client;
	client = null;
	old.close();
	resetState();
	renderWidget();
}

function resetState(): void {
	state = { filePath: null, cursorLine: null, selection: null };
}

function renderWidget(): void {
	if (!ui) return;
	if (!client?.isConnected()) {
		ui.setWidget(WIDGET_KEY, undefined);
		return;
	}
	const ideName = client.lockfile.ideName;
	let body: string;
	if (state.selection && state.filePath) {
		body = `${ideName} · Lines ${state.selection.startLine + 1}-${state.selection.endLine + 1} selected in ${basename(state.filePath)}`;
	} else if (state.filePath) {
		body = `${ideName} · In ${basename(state.filePath)}`;
	} else {
		body = ideName;
	}
	ui.setWidget(WIDGET_KEY, [body]);
}

function onNotification(method: string, params: unknown): void {
	if (method !== "selection_changed" || !params || typeof params !== "object") return;
	const p = params as {
		text?: string;
		filePath?: string;
		selection?: { start: { line: number }; end: { line: number }; isEmpty: boolean };
	};
	if (!p.filePath || !p.selection) return;
	state.filePath = p.filePath;
	state.cursorLine = p.selection.start.line;
	state.selection = p.selection.isEmpty
		? null
		: { startLine: p.selection.start.line, endLine: p.selection.end.line, text: p.text ?? "" };
	renderWidget();
}

function renderEditorBlock(): string | null {
	if (!state.filePath) return null;
	const out = ["<editor>", `  <file>${state.filePath}</file>`];
	if (state.cursorLine !== null) out.push(`  <cursor>line ${state.cursorLine + 1}</cursor>`);
	if (state.selection) {
		const lines = state.selection.text.split("\n");
		const text =
			lines.length <= MAX_SELECTION_LINES
				? state.selection.text
				: `${lines.slice(0, MAX_SELECTION_LINES).join("\n")}\n... <truncated ${lines.length - MAX_SELECTION_LINES} more lines>`;
		out.push(`  <selection lines="${state.selection.startLine + 1}-${state.selection.endLine + 1}">`);
		out.push(text);
		out.push("  </selection>");
	}
	out.push("</editor>");
	return out.join("\n");
}

function parseDiffResult(result: { content?: { text?: string }[] }): { saved: boolean; text: string } {
	const items = result?.content ?? [];
	const marker = items[0]?.text;
	if (marker === "FILE_SAVED") return { saved: true, text: items[1]?.text ?? "" };
	return { saved: false, text: "" };
}

const MAX_DIAGNOSTICS = 50;

type Diagnostic = {
	severity: string;
	message: string;
	source?: string;
	range: { start: { line: number; character: number }; end: { line: number; character: number } };
};

async function fetchDiagnosticsBlock(): Promise<string | null> {
	if (!client?.isConnected()) return null;
	let result: { content?: { text?: string }[] };
	try {
		result = await client.callTool("getDiagnostics", {});
	} catch {
		return null;
	}
	const text = result?.content?.[0]?.text;
	if (!text) return null;
	let parsed: Record<string, Diagnostic[]>;
	try {
		parsed = JSON.parse(text);
	} catch {
		return null;
	}
	const lines: string[] = [];
	for (const [uri, items] of Object.entries(parsed)) {
		for (const d of items) {
			if (d.severity !== "Error" && d.severity !== "Warning") continue;
			lines.push(
				`${uri}:${d.range.start.line + 1}:${d.range.start.character + 1} [${d.severity}] ${d.message}`,
			);
			if (lines.length >= MAX_DIAGNOSTICS) break;
		}
		if (lines.length >= MAX_DIAGNOSTICS) break;
	}
	if (lines.length === 0) return null;
	return `<lsp_diagnostics>\n${lines.join("\n")}\n</lsp_diagnostics>`;
}

function applyEdits(original: string, edits: { oldText: string; newText: string }[]): string {
	let result = original;
	for (const edit of edits) {
		const idx = result.indexOf(edit.oldText);
		if (idx === -1) throw new Error("edit oldText not found in file");
		if (result.indexOf(edit.oldText, idx + 1) !== -1) {
			throw new Error("edit oldText not unique in file");
		}
		// slice+concat avoids String.replace's $N pattern interpretation.
		result = result.slice(0, idx) + edit.newText + result.slice(idx + edit.oldText.length);
	}
	return result;
}

type PickResult =
	| { kind: "selected"; lockfile: Lockfile }
	| { kind: "none" }
	| { kind: "cancelled" };

async function pickLockfile(
	cwd: string,
	ui: { select: (t: string, o: string[]) => Promise<string | undefined> },
	current?: Lockfile,
): Promise<PickResult> {
	const candidates = await findCandidateLockfiles(cwd);
	if (candidates.length === 0) return { kind: "none" };
	const labels = candidates.map((c) => {
		const folder = c.workspaceFolders[0] ?? "?";
		const marker = current && c.port === current.port && c.pid === current.pid ? " · (connected)" : "";
		return `${c.ideName} · ${folder} · pid=${c.pid} port=${c.port}${marker}`;
	});
	const title = current ? "Select IDE (toggle to disconnect)" : "Connect to IDE";
	const choice = await ui.select(title, labels);
	if (!choice) return { kind: "cancelled" };
	const lockfile = candidates[labels.indexOf(choice)];
	return lockfile ? { kind: "selected", lockfile } : { kind: "cancelled" };
}

/**
 * Find lockfiles that match the given cwd, have a live PID, and are listening.
 */
async function findCandidateLockfiles(cwd: string): Promise<Lockfile[]> {
	const all = await listLockfiles();
	const candidates: Lockfile[] = [];
	for (const lf of all) {
		if (!matchesCwd(lf, cwd)) continue;
		if (!isPidAlive(lf.pid)) continue;
		if (!(await isPortListening(lf.port))) continue;
		candidates.push(lf);
	}
	return candidates;
}

/**
 * Create an IdeClient, wire up handlers, and connect.
 */
async function connectToLockfile(lockfile: Lockfile, ctx: ExtensionContext): Promise<IdeClient | null> {
	const next = new IdeClient(lockfile);
	ui = ctx.ui;
	next.onNotification = onNotification;
	next.onClose = () => {
		if (client === next) {
			client = null;
			resetState();
			renderWidget();
			ui?.notify("IDE disconnected", "warning");
		}
	};
	try {
		await next.connect();
	} catch (err) {
		ctx.ui.notify(`Failed to connect: ${err instanceof Error ? err.message : String(err)}`, "error");
		return null;
	}
	client = next;
	setStickyLockfile(lockfile);
	renderWidget();
	return next;
}

/**
 * Auto-connect to an IDE.
 *
 * When `preferSticky` is true (session replacement flow), tries the sticky
 * IDE from the previous session first, bypassing the single-candidate rule.
 * Falls back to the cold-start rule when sticky is absent or stale.
 *
 * When `preferSticky` is false (cold startup), connects only when exactly one
 * valid IDE candidate exists for the cwd.
 */
async function autoConnect(ctx: ExtensionContext, options: { preferSticky: boolean }): Promise<void> {
	if (client?.isConnected()) return;
	if (!isAutoconnectEnabled(ctx.cwd)) return;

	let candidates = await findCandidateLockfiles(ctx.cwd);

	if (options.preferSticky) {
		const sticky = getStickyLockfile();
		if (sticky) {
			const candidate = candidates.find((c) => sameLockfile(c, sticky));
			if (candidate) {
				const connected = await connectToLockfile(candidate, ctx);
				if (connected) {
					ctx.ui.notify(`Reconnected to ${candidate.ideName}`, "info");
					return;
				}
				// Treat a failed sticky reconnect as stale. Do not retry the
				// same lockfile in the cold-start fallback below.
				clearStickyLockfile();
				candidates = candidates.filter((c) => !sameLockfile(c, candidate));
			} else {
				// Sticky IDE is gone; clear it and fall through to cold start logic.
				clearStickyLockfile();
			}
		}
	}

	if (candidates.length !== 1) return;
	const lockfile = candidates[0];
	const connected = await connectToLockfile(lockfile, ctx);
	if (connected) {
		ctx.ui.notify(`Auto-connected to ${lockfile.ideName}`, "info");
	}
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", async (event, ctx) => {
		if (event.reason === "startup") {
			await autoConnect(ctx, { preferSticky: false });
		}
		if (event.reason === "new" || event.reason === "resume" || event.reason === "reload") {
			await autoConnect(ctx, { preferSticky: true });
		}
	});

	pi.registerCommand("ide", {
		description: "Connect to a running IDE for ambient context and IDE-routed diffs. Select the current IDE to disconnect.",
		async handler(_args, ctx) {
			const wasConnected = client?.isConnected() ?? false;
			const currentLockfile = wasConnected ? client!.lockfile : undefined;
			const pick = await pickLockfile(ctx.cwd, ctx.ui, currentLockfile);
			if (pick.kind === "cancelled") return;

			if (wasConnected) {
				if (pick.kind === "none") {
					disconnectFromIde();
					ctx.ui.notify(`Disconnected from ${currentLockfile!.ideName}`, "warning");
					return;
				}
				const same =
					pick.lockfile.port === currentLockfile!.port &&
					pick.lockfile.pid === currentLockfile!.pid;
				if (same) {
					disconnectFromIde();
					ctx.ui.notify(`Disconnected from ${currentLockfile!.ideName}`, "warning");
					return;
				}
				// Switch to a different IDE
				disconnectFromIde();
			}

			if (pick.kind === "none") {
				ctx.ui.notify("No running IDE found for this project", "warning");
				return;
			}

			await connectToLockfile(pick.lockfile, ctx);
		},
	});

	// Editor state (file/cursor/selection) attaches only to real user
	// prompts. Pi serializes custom context messages as user messages, so
	// injecting the static <editor> block on tool-call continuations read as
	// "the user just opened <file>, no new message" and the model narrated
	// it at the start of every thought.
	// Diagnostics get two paths: a fresh snapshot alongside user prompts
	// (mirrors what the user sees in the editor), and mid-run injection only
	// when they actually change — LSP lags behind edits, so re-injecting
	// identical diagnostics right after a write reads as stale.
	let lastDiagnostics: string | null = null;
	pi.on("context", async (event) => {
		const last = event.messages[event.messages.length - 1];
		const isUserPrompt = last?.role === "user";
		const blocks: string[] = [];
		if (isUserPrompt) {
			const editor = renderEditorBlock();
			if (editor) blocks.push(editor);
		}
		const diagnostics = await fetchDiagnosticsBlock();
		if (diagnostics && (isUserPrompt || diagnostics !== lastDiagnostics)) {
			blocks.push(diagnostics);
			lastDiagnostics = diagnostics;
		} else if (!diagnostics) {
			lastDiagnostics = null;
		}
		if (blocks.length === 0) return;
		return {
			messages: [
				...event.messages,
				{
					role: "custom",
					customType: "pi-ide.editor-context",
					content: blocks.join("\n\n"),
					display: false,
					timestamp: Date.now(),
				},
			],
		};
	});

	pi.on("tool_call", async (event, ctx) => {
		if (!client?.isConnected()) return;

		let path: string;
		let originalContent: string;
		let proposedContent: string;
		let applyResult: (text: string) => void;

		if (isToolCallEventType("write", event)) {
			const writeEvent = event;
			path = resolvePath(ctx.cwd, writeEvent.input.path);
			try {
				originalContent = await readFile(path, "utf-8");
			} catch {
				originalContent = "";
			}
			proposedContent = writeEvent.input.content;
			applyResult = (text) => {
				writeEvent.input.content = text;
			};
		} else if (isToolCallEventType("edit", event)) {
			const editEvent = event;
			path = resolvePath(ctx.cwd, editEvent.input.path);
			try {
				originalContent = await readFile(path, "utf-8");
			} catch {
				return;
			}
			try {
				proposedContent = applyEdits(originalContent, editEvent.input.edits);
			} catch (err) {
				ctx.ui.notify(
					`pi-ide: edit preview failed (${err instanceof Error ? err.message : String(err)})`,
					"warning",
				);
				return;
			}
			applyResult = (text) => {
				editEvent.input.edits = [{ oldText: originalContent, newText: text }];
			};
		} else {
			return;
		}

		const tabName = `pi-${event.toolName}:${event.toolCallId}`;
		let result: { content?: { text?: string }[] };
		try {
			result = await client.callTool("openDiff", {
				old_file_path: path,
				new_file_path: path,
				new_file_contents: proposedContent,
				tab_name: tabName,
			});
		} catch (err) {
			ctx.ui.notify(`IDE diff failed: ${err instanceof Error ? err.message : String(err)}`, "warning");
			return;
		}
		void client.callTool("close_tab", { tab_name: tabName }).catch(() => {});
		const parsed = parseDiffResult(result);
		if (!parsed.saved) return { block: true, reason: `user rejected the ${event.toolName} in IDE` };
		applyResult(parsed.text);
		return undefined;
	});

	pi.on("session_shutdown", () => {
		client?.close();
		renderWidget();
		client = null;
		resetState();
	});
}
