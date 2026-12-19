import { basename } from "node:path";
import {
	SettingsManager,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { IdeClient, isPidAlive, isPortListening, listLockfiles, type Lockfile, matchesCwd } from "./client.ts";
import { registerReviewTools, Reviews } from "./reviews.ts";
import { navigationSettings, registerEditorBufferTool, registerNavigationTools, Walkthrough } from "./editor-tools.ts";
import { CodeReview } from "./code-review.ts";
import { enableCards, flushCard, toggleLatestCard } from "./walkthrough-panel.ts";
import { registerLspTools } from "./lsp-tools.ts";
import { createToolExposure, editorCapabilities, presentationGuidance } from "./tool-exposure.ts";

type Selection = { startLine: number; endLine: number; text: string };
type EditorState = { filePath: string | null; cursorLine: number | null; selection: Selection | null; modified?: boolean };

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
const reviews = new Reviews(renderWidget);
let walkthrough: Walkthrough | undefined;
let codeReview: CodeReview | undefined;
let syncTools: ReturnType<typeof createToolExposure>;

function disconnectFromIde(ctx: ExtensionContext): void {
	clearStickyLockfile();
	closeConnection(ctx);
	syncTools(null);
}

function closeConnection(ctx: ExtensionContext): void {
	const old = client;
	client = null;
	if (old) {
		reviews.disconnect(old);
		old.close();
	}
	resetState(ctx);
	renderWidget();
}

function resetState(ctx: ExtensionContext): void {
	codeReview?.reset();
	walkthrough?.disconnect(ctx);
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
	const status = codeReview?.status() ?? walkthrough?.status();
	if (status) body += " · " + status;
	const pending = reviews.size;
	ui.setWidget(WIDGET_KEY, [pending ? `${body} · ${pending} IDE review${pending === 1 ? "" : "s"}` : body]);
}

function onNotification(method: string, params: unknown): void {
	if (method !== "selection_changed" || !params || typeof params !== "object") return;
	const p = params as {
		text?: string;
		filePath?: string;
		cleared?: boolean;
		modified?: boolean;
		selection?: { start: { line: number }; end: { line: number }; isEmpty: boolean };
	};
	if (p.cleared) {
		state = { filePath: null, cursorLine: null, selection: null };
		renderWidget();
		return;
	}
	if (!p.filePath || !p.selection) return;
	state.filePath = p.filePath;
	state.modified = p.modified;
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
	if (state.modified) out.push("  <buffer_modified>Unsaved changes. Use read_editor_buffer for current editor text; read and build commands see disk.</buffer_modified>");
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
		result = await client.callTool("getDiagnostics", {}, 750);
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
	next.onNotification = (method, params) => {
		if (method === "review_resolved") {
			reviews.onNotification(next, params);
		} else if (method === "code_review_changed" && client === next) {
			codeReview?.update(params);
			renderWidget();
		} else if (method === "walkthrough_changed") {
			if (client === next) walkthrough?.onNotification(params, ctx);
		} else if (method === "walkthrough_explain") {
			if (client === next) walkthrough?.explain(params, ctx);
		} else if (method === "code_review_explain") {
			// The editor's explain key (R / Alt-r): regenerate, retry or resume.
			if (client === next) codeReview?.regenerate(ctx);
		} else if (method === "code_review_explanation") {
			// The editor's explanation key: expand or collapse the latest card.
			if (client === next && !toggleLatestCard(ctx.ui)) ctx.ui.notify("No longer explanation to show yet.", "info");
		} else {
			onNotification(method, params);
		}
	};
	next.onClose = () => {
		if (client === next) {
			client = null;
			reviews.disconnect(next);
			syncTools(null);
			resetState(ctx);
			renderWidget();
			ui?.notify("IDE disconnected; pending reviews were cancelled", "warning");
		}
	};
	try {
		await next.connect();
	} catch (err) {
		ctx.ui.notify(`Failed to connect: ${err instanceof Error ? err.message : String(err)}`, "error");
		return null;
	}
	client = next;
	syncTools(next);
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
	walkthrough = new Walkthrough(pi, renderWidget);
	registerReviewTools(pi, reviews, () => client);
	registerNavigationTools(pi, () => client, walkthrough);
	registerEditorBufferTool(pi, () => client);
	registerLspTools(pi, reviews, () => client);
	codeReview = new CodeReview(pi, () => client, () => Boolean(reviews.size || walkthrough?.status()));

	syncTools = createToolExposure(pi);
	pi.on("session_start", async (event, ctx) => {
		syncTools(client);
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
					disconnectFromIde(ctx);
					ctx.ui.notify(`Disconnected from ${currentLockfile!.ideName}`, "warning");
					return;
				}
				const same =
					pick.lockfile.port === currentLockfile!.port &&
					pick.lockfile.pid === currentLockfile!.pid;
				if (same) {
					disconnectFromIde(ctx);
					ctx.ui.notify(`Disconnected from ${currentLockfile!.ideName}`, "warning");
					return;
				}
				// Switch to a different IDE
				disconnectFromIde(ctx);
			}

			if (pick.kind === "none") {
				ctx.ui.notify("No running IDE found for this project", "warning");
				return;
			}

			await connectToLockfile(pick.lockfile, ctx);
		},
	});

	// Moving through a walkthrough happens in the editor (:PiWalk); Pi keeps
	// only what is useful from here.
	pi.registerCommand("ide-walk", {
		description: "Walkthrough: explain (regenerate the current stop's explanation) or end.",
		getArgumentCompletions: (prefix: string) => {
			if (/\s/.test(prefix)) return null;
			const items = [
				{ value: "explain", label: "explain", description: "Regenerate the current stop's explanation" },
				{ value: "end", label: "end", description: "End the walkthrough" },
			].filter(item => item.value.startsWith(prefix));
			return items.length ? items : null;
		},
		async handler(args, ctx) {
			const action = args.trim();
			try {
				if (!client?.isConnected() || !walkthrough) throw new Error("No editor is connected.");
				if (action === "explain") return walkthrough.explainCurrent(ctx);
				if (action !== "end") throw new Error("Usage: /ide-walk explain | end");
				const result = await walkthrough.navigate(client, ctx, "end", undefined, true);
				ctx.ui.notify(result.content[0].text, "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
			}
		},
	});

	// PoC: review and walkthrough explanations become collapsible chat cards.
	enableCards(pi);

	pi.on("input", () => {
		// Place a pending explanation card above the question that refers to it.
		flushCard();
		walkthrough?.onUserInput();
	});
	pi.on("message_start", (event, ctx) => walkthrough?.onMessageStart(event, ctx));
	pi.on("agent_end", (event, ctx) => walkthrough?.onAgentEnd(event, ctx));
	pi.on("agent_settled", (event, ctx) => walkthrough?.onAgentSettled(event.aborted, ctx));

	pi.on("model_select", () => {
		walkthrough?.stopPrefetch();
		codeReview?.modelChanged();
	});
	pi.on("before_agent_start", async (event) => {
		walkthrough?.pausePrefetch();
		const guidance = presentationGuidance(editorCapabilities(client, pi.getActiveTools()));
		if (guidance) return { systemPrompt: event.systemPrompt + "\n\n" + guidance };
	});

	pi.on("context", async (event, ctx) => {
		const latestUser = event.messages.findLast((message) => message.role === "user");
		const blocks: string[] = [];
		// An empty window or a focused peek has no file selection, but the
		// editor is still available. Keep connection data out of the transcript.
		if (client?.isConnected()) {
			const capabilities = editorCapabilities(client, pi.getActiveTools());
			const connection = {
				editor: client.lockfile.ideName,
				capabilities,
				walkthroughNotes: capabilities.includes("walkthrough")
					? (navigationSettings(ctx.cwd).editorNotes ? "editor" : "chat") : undefined,
			};
			blocks.push(`<ide_connection>\n${JSON.stringify(connection).replaceAll("<", "\\u003c")}\n</ide_connection>`);
		}
		const editor = renderEditorBlock();
		if (editor) blocks.push(editor);
		walkthrough?.capture(client);
		const activeStop = walkthrough?.context();
		if (activeStop) blocks.push(activeStop);
		const review = codeReview?.context();
		if (review) blocks.push(review);
		const pending = await reviews.context(latestUser?.timestamp);
		if (pending) blocks.push(pending);
		const diagnostics = await fetchDiagnosticsBlock();
		if (diagnostics) blocks.push(diagnostics);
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

	pi.on("session_shutdown", (_event, ctx) => {
		closeConnection(ctx);
		reviews.resetConversation();
	});
}
