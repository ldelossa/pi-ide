import { randomUUID } from "node:crypto";
import { relative, resolve } from "node:path";
import { SettingsManager, type AgentEndEvent, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { IdeClient, McpResult } from "./client.ts";

export const pathField = { type: "string", minLength: 1, description: "Absolute path or path relative to Pi's working directory" };
export const positive = { type: "integer", minimum: 1 };
export const locationFields = {
	path: pathField,
	line: { ...positive, description: "1-based line" },
	column: { ...positive, description: "Optional 1-based UTF-8 byte column" },
};
export const objectSchema = (properties: Record<string, object>, required: string[]) => ({
	type: "object", properties, required, additionalProperties: false,
});
export const MAX_EDITOR_TIMEOUT_MS = 4000;

export const textResult = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });

export function requireTool(currentClient: () => IdeClient | null, name: string): IdeClient {
	const client = currentClient();
	if (!client?.isConnected()) throw new Error("No editor is connected. Connect with /ide.");
	if (!client.supportsTool(name)) throw new Error(`The connected editor does not support ${name}.`);
	return client;
}

export function expectEditor(result: McpResult, ...markers: string[]): string {
	const marker = result?.content?.[0]?.text;
	if (!markers.includes(marker)) throw new Error(marker || `Expected ${markers.join(" or ")} from the editor.`);
	return marker;
}

export function decodeEditor<T>(result: McpResult): T {
	const text = result?.content?.[0]?.text;
	if (typeof text !== "string") throw new Error("Invalid editor response.");
	return JSON.parse(text) as T;
}

type Location = { path: string; line: number; column?: number };
type Stop = Location & { note: string };
type ActiveStop = Stop & { id: string; title: string; index: number; total: number; noteShown: boolean };

export function navigationSettings(cwd: string): { auto: boolean; editorNotes: boolean } {
	const raw = (SettingsManager.create(cwd).getGlobalSettings() as Record<string, unknown>)["pi-ide"];
	const value = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
	return { auto: value.revealFile === "auto", editorNotes: value.walkthroughNotes === "editor" };
}

function location(value: Location, cwd: string): Location {
	if (typeof value.path !== "string" || !value.path.trim() || /[\x00-\x1f\x7f]/.test(value.path)) throw new Error("Expected a file path.");
	if (!Number.isSafeInteger(value.line) || value.line < 1 || (value.column !== undefined && (!Number.isSafeInteger(value.column) || value.column < 1))) {
		throw new Error("Line and byte column must be positive integers.");
	}
	return { path: resolve(cwd, value.path), line: value.line, ...(value.column === undefined ? {} : { column: value.column }) };
}

function walkText(value: string, max: number, label: string): string {
	if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value, "utf8") > max || /[\x00-\x08\x0b-\x1f\x7f]/.test(value)) {
		throw new Error(`Expected ${label} of at most ${max} bytes, without control characters.`);
	}
	return value.trim();
}

function target(stop: Location, cwd?: string): string {
	const path = cwd ? relative(cwd, stop.path) || stop.path : stop.path;
	return `${path}:${stop.line}${stop.column ? `:${stop.column}` : ""}`;
}

async function permitted(ctx: ExtensionContext, auto: boolean, title: string, body: string, signal?: AbortSignal): Promise<boolean> {
	signal?.throwIfAborted();
	if (!auto && !ctx.hasUI) throw new Error("Editor navigation requires approval, but this session has no confirmation UI.");
	const allowed = auto || await ctx.ui.confirm(title, body, { signal });
	signal?.throwIfAborted();
	return allowed;
}

export class Walkthrough {
	// Older editors do not identify the origin of a movement.
	private pending = 0;

	async request<T>(send: () => Promise<T>): Promise<T> {
		this.pending++;
		try {
			return await send();
		} finally {
			this.pending--;
		}
	}

	private active?: ActiveStop;
	private explanationsPaused = false;
	private approval?: { id: string; paths: Set<string> };

	private readonly pi: ExtensionAPI;

	constructor(pi: ExtensionAPI) {
		this.pi = pi;
	}

	reset(): void {
		this.active = undefined;
		this.approval = undefined;
		this.explanationsPaused = false;
	}

	// Use the completed run, not individual streaming updates or rendered error text.
	// Only a successful user turn proves that the user can get an answer again.
	onAgentEnd({ messages }: AgentEndEvent, ctx: ExtensionContext): void {
		if (!this.active) return;
		const reply = messages.findLast((m) => m.role === "assistant");
		if (reply?.role !== "assistant") return;
		const userTurn = messages.some((m) => m.role === "user");
		if (this.explanationsPaused) {
			if (userTurn && reply.stopReason === "stop") this.explanationsPaused = false;
			return;
		}
		if (reply.stopReason !== "error" ||
			!/(?:\busage limit (?:has been )?reached\b|\busage_limit_reached\b|\binsufficient_quota\b|\bexceeded your current quota\b)/i.test(reply.errorMessage ?? "")) return;
		const explanation = messages.findLast((m) => m.role === "custom" && m.customType === "pi-ide.walkthrough-explain");
		if (explanation?.role === "custom") {
			if ((explanation.details as { walkthroughId?: string } | undefined)?.walkthroughId !== this.active.id) return;
		} else if (!userTurn) return;
		this.explanationsPaused = true;
		if (ctx.hasUI) ctx.ui.notify("Usage limit reached. Walkthrough notes and navigation still work. Automatic explanations will resume after your next successful prompt.", "warning");
	}

	// Only Pi's confirmed preview can grant access. Editor notifications identify
	// the active tour but must never add paths to its scope.
	approve(id: string, stops: Stop[]): void {
		this.approval = { id, paths: new Set(stops.map((stop) => stop.path)) };
	}

	covers(path: string): boolean {
		return this.approval !== undefined && this.approval.id === this.active?.id && this.approval.paths.has(path);
	}

	update(params: unknown): void {
		if (!params || typeof params !== "object") return;
		const value = params as Partial<ActiveStop> & { ended?: boolean; origin?: "editor" | "pi" };
		if (typeof value.id !== "string") return;
		if (value.ended) {
			if (this.active?.id === value.id) this.reset();
			else if (this.approval?.id === value.id) this.approval = undefined;
			return;
		}
		if (typeof value.title !== "string" || typeof value.path !== "string" || typeof value.note !== "string" ||
			typeof value.index !== "number" || typeof value.total !== "number" || typeof value.line !== "number") return;
		if (this.active?.id !== value.id) {
			this.explanationsPaused = false;
			if (this.approval?.id !== value.id) this.approval = undefined;
		}
		const stop = this.active = value as ActiveStop;
		const note = `${stop.title} (${stop.index}/${stop.total}) · ${target(stop)}\n${stop.note}`;
		// Re-iterate every stop so the transcript keeps its order, even after jumps.
		this.pi.sendMessage({
			customType: "pi-ide.walkthrough-note", display: true,
			content: note,
			details: { editorNoteShown: stop.noteShown },
		}, { triggerTurn: false, deliverAs: "steer" });
		if (this.explanationsPaused) return;
		// Notifications may arrive after a tool reply or during a different RPC.
		if (value.origin === "editor" || (value.origin === undefined && this.pending === 0)) {
			this.pi.sendMessage({
				customType: "pi-ide.walkthrough-explain", display: false, details: { walkthroughId: stop.id },
				content: "Explain this stop now: what the code does and why it matters here. Then wait for the user. Do not advance.",
			}, { triggerTurn: true, deliverAs: "steer" });
		}
	}

	arrival(first?: { id: string; stop: Stop; total: number }): ReturnType<typeof textResult> {
		// The first notification may arrive before or after the start acknowledgement.
		const stop = this.active;
		let heading = stop ? `Stop ${stop.index}/${stop.total} · ${target(stop)}` : "Walkthrough stop reached";
		if (first && stop?.id !== first.id) {
			heading = `Stop 1/${first.total} · ${target(first.stop)}\n${first.stop.note}`;
		}
		return textResult(`${heading}\nExplain this stop now: what the code does and why it matters here. Then wait for the user. Do not advance.`);
	}

	context(): string | null {
		if (!this.active) return null;
		return `<ide_walkthrough>\nUse navigate_walkthrough only for user-requested movement or ending the tour. Jump by index only on explicit request. Never silently skip an unreachable stop. It reveals the stop itself. Do not call reveal_file to advance or repeat it. Questions do not move the tour.\nStops may be reached out of order when the user jumps in the editor. Explain the current stop and do not treat an unvisited earlier stop as a mistake.\n${JSON.stringify(this.active).replaceAll("<", "\\u003c")}\n</ide_walkthrough>`;
	}
}

export function registerEditorBufferTool(pi: ExtensionAPI, currentClient: () => IdeClient | null): void {
	pi.registerTool({
		name: "read_editor_buffer", label: "read editor buffer",
		description: "Read a loaded ordinary editor buffer, including unsaved text, without saving. Offsets and limits are in lines. Use read for disk or read_ide_draft for review drafts.",
		parameters: objectSchema({
			path: pathField, offset: positive, limit: { ...positive, maximum: 200 },
			continuation: { type: "string", description: "If clippedLine, pass the returned continuation instead of offset to finish the same line before reading nextOffset." },
		}, ["path"]),
		async execute(_id, params, signal, _update, ctx) {
			const client = requireTool(currentClient, "readEditorBuffer");
			const input = params as { path: string; offset?: number; limit?: number; continuation?: string };
			if (input.continuation !== undefined) {
				if (input.offset !== undefined) throw new Error("Use continuation instead of offset.");
				if (!client.supportsInput("readEditorBuffer", "continuation")) throw new Error("This editor does not support line continuation.");
			}
			const path = location({ path: input.path, line: 1 }, ctx.cwd).path;
			signal?.throwIfAborted();
			const snapshot = decodeEditor<{ path: string; modified: boolean; revision: string; offset: number; totalLines: number;
				nextOffset?: number; clippedLine?: boolean; continuation?: string; text: string }>(await client.callTool("readEditorBuffer", { ...input, path }, MAX_EDITOR_TIMEOUT_MS, signal));
			const { text, ...metadata } = snapshot;
			if (typeof text !== "string" || typeof snapshot.modified !== "boolean") throw new Error("Invalid editor buffer snapshot.");
			return textResult(`Live editor buffer (${snapshot.modified ? "unsaved changes" : "no unsaved changes"}), not a disk read.\n${JSON.stringify(metadata)}\n${text}`);
		},
	});
}

export function registerNavigationTools(pi: ExtensionAPI, currentClient: () => IdeClient | null, walkthrough: Walkthrough): void {
	pi.registerTool({
		name: "reveal_file", label: "reveal file",
		description: "Show one file location in the connected editor. Does not edit the file or advance a walkthrough.",
		promptGuidelines: ["Use reveal_file for a requested editor jump. Do not reveal after every edit. Choosing IDE versus chat is a presentation choice, not permission: the tool owns navigation approval."],
		parameters: objectSchema(locationFields, ["path", "line"]),
		async execute(_id, params, signal, _update, ctx) {
			const client = requireTool(currentClient, "revealFile");
			const stop = location(params as Location, ctx.cwd);
			signal?.throwIfAborted();
			if (!walkthrough.covers(stop.path) && !await permitted(ctx, navigationSettings(ctx.cwd).auto, "Reveal file in the editor?", target(stop, ctx.cwd), signal)) {
				return textResult("Reveal declined. The editor did not navigate. Do not retry unless the user asks.");
			}
			if (currentClient() !== client) throw new Error("The editor connection changed before the reveal.");
			expectEditor(await client.callTool("revealFile", stop, MAX_EDITOR_TIMEOUT_MS), "FILE_REVEALED");
			return textResult(`Revealed ${target(stop, ctx.cwd)}.`);
		},
	});
	pi.registerTool({
		name: "start_walkthrough", label: "start walkthrough",
		renderCall(args, theme, context) {
			// The streaming JSON parser can return a partially written last stop.
			// Show the current stop number, not a guessed total or approval state.
			const input = args as { title?: unknown; stops?: unknown } | undefined;
			const count = Array.isArray(input?.stops) ? input.stops.length : 0;
			const complete = context.argsComplete || context.executionStarted;
			const label = complete ? "Start walkthrough" : "Preparing walkthrough";
			const status = complete ? `${count} stop${count === 1 ? "" : "s"}` : count ? `drafting stop ${count}` : "receiving stops…";
			const title = typeof input?.title === "string" ? input.title.slice(0, 180).replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim() : "";
			const heading = theme.fg("toolTitle", theme.bold(label)) + theme.fg("muted", ` · ${status}`);
			return new Text(title ? `${heading}\n${title}` : heading, 0, 0);
		},
		description: "Guide the user through verified source locations in the IDE, one stop at a time. Start at stop 1 after the user chooses an IDE walkthrough.",
		promptSnippet: "Start an interactive, user-paced code walkthrough in the connected IDE.",
		promptGuidelines: ["Starting a walkthrough lands on stop 1. Explain it in the same response, just like a next or previous stop. A tour overview, editor note or navigation instructions alone are not an explanation."],
		parameters: objectSchema({
			title: { type: "string", minLength: 1, maxLength: 180 },
			stops: { type: "array", minItems: 1, maxItems: 100, items: objectSchema({ ...locationFields,
				note: { type: "string", minLength: 1, maxLength: 1000 },
			}, ["path", "line", "note"]) },
		}, ["title", "stops"]),
		async execute(_id, params, signal, _update, ctx) {
			const client = requireTool(currentClient, "startWalkthrough");
			if (!client.supportsTool("navigateWalkthrough")) throw new Error("This editor cannot navigate a walkthrough.");
			const input = params as { title: string; stops: Stop[] };
			const title = walkText(input.title, 180, "a title");
			if (!Array.isArray(input.stops) || input.stops.length < 1 || input.stops.length > 100) throw new Error("Use 1–100 walkthrough stops.");
			const stops = input.stops.map((stop) => ({ ...location(stop, ctx.cwd), note: walkText(stop.note, 1000, "a stop note") }));
			const preferences = navigationSettings(ctx.cwd);
			const preview = stops.map((stop, index) => `${index + 1}. ${target(stop, ctx.cwd)}`).join("\n");
			const body = `Allow reveals anywhere in these files while this walkthrough is active?\n\n${preview}`;
			if (!await permitted(ctx, preferences.auto, `Start walkthrough: ${title}?`, body, signal)) {
				return textResult("Walkthrough declined. Do not retry unless the user asks.");
			}
			if (currentClient() !== client) throw new Error("The editor connection changed before the walkthrough.");
			const id = randomUUID();
			const started = await walkthrough.request(() => client.callTool("startWalkthrough", {
				id, title, stops, show_notes: preferences.editorNotes,
			}, MAX_EDITOR_TIMEOUT_MS));
			expectEditor(started, "WALKTHROUGH_STARTED");
			if (!preferences.auto && currentClient() === client) walkthrough.approve(id, stops);
			return walkthrough.arrival({ id, stop: stops[0], total: stops.length });
		},
	});
	pi.registerTool({
		name: "navigate_walkthrough", label: "navigate walkthrough",
		description: "Next, back, jump to an explicitly requested stop number, or end the active walkthrough. Only move on user request. Do not automatically skip invalid stops.",
		parameters: objectSchema({
			action: { type: "string", enum: ["next", "back", "end", "jump"] },
			index: { ...positive, description: "1-based stop number. Required only for jump." },
		}, ["action"]),
		async execute(_id, params, signal) {
			const client = requireTool(currentClient, "navigateWalkthrough");
			const { action, index } = params as { action: string; index?: number };
			if (action === "jump") {
				if (!Number.isSafeInteger(index) || !index || index < 1) throw new Error("Specify a positive stop index for jump.");
				if (!client.supportsInput("navigateWalkthrough", "index")) throw new Error("This editor only supports next, back and end.");
			} else if (index !== undefined) throw new Error("Only jump takes a stop index.");
			signal?.throwIfAborted();
			const moved = await walkthrough.request(() => client.callTool("navigateWalkthrough", { action, index }, MAX_EDITOR_TIMEOUT_MS));
			const result = expectEditor(moved, "WALKTHROUGH_MOVED", "WALKTHROUGH_BOUNDARY");
			if (result === "WALKTHROUGH_BOUNDARY") return textResult("No walkthrough stop in that direction.");
			if (action === "end") return textResult("Walkthrough ended.");
			return walkthrough.arrival();
		},
	});
}
