import { randomUUID } from "node:crypto";
import { relative, resolve } from "node:path";
import { SettingsManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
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

function settings(cwd: string): { auto: boolean; editorNotes: boolean } {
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

// True while a Pi navigation tool is awaiting its editor RPC, so its
// walkthrough_changed notification records the stop without starting another turn.
let navigationInFlight = false;

export class Walkthrough {
	private active?: ActiveStop;
	private approval?: { id: string; paths: Set<string> };

	private readonly pi: ExtensionAPI;

	constructor(pi: ExtensionAPI) {
		this.pi = pi;
	}

	reset(): void {
		this.active = undefined;
		this.approval = undefined;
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
		const value = params as Partial<ActiveStop> & { ended?: boolean };
		if (typeof value.id !== "string") return;
		if (value.ended) {
			if (this.active?.id === value.id) this.reset();
			else if (this.approval?.id === value.id) this.approval = undefined;
			return;
		}
		if (typeof value.title !== "string" || typeof value.path !== "string" || typeof value.note !== "string" ||
			typeof value.index !== "number" || typeof value.total !== "number" || typeof value.line !== "number") return;
		if (this.active?.id !== value.id && this.approval?.id !== value.id) {
			this.approval = undefined;
		}
		const stop = this.active = value as ActiveStop;
		const note = `${stop.title} (${stop.index}/${stop.total}) · ${target(stop)}\n${stop.note}`;
		// Re-iterate every stop so the transcript keeps its order, even after jumps.
		this.pi.sendMessage({
			customType: "pi-ide.walkthrough-note", display: true,
			content: note,
			details: { editorNoteShown: stop.noteShown },
		}, { triggerTurn: false, deliverAs: "steer" });
		// A Neovim-initiated jump (no navigation tool in flight) starts a turn to
		// explain the stop, so out-of-order jumps still read clearly.
		if (!navigationInFlight) {
			this.pi.sendMessage({
				customType: "pi-ide.walkthrough-explain", display: false,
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
		return `<ide_walkthrough>\nUse navigate_walkthrough for next or previous only when the user asks. It reveals the stop itself. Do not call reveal_file to advance or repeat it. Questions do not move the tour.\nStops may be reached out of order when the user jumps in the editor. Explain the current stop and do not treat an unvisited earlier stop as a mistake.\n${JSON.stringify(this.active).replaceAll("<", "\\u003c")}\n</ide_walkthrough>`;
	}
}

export function registerEditorBufferTool(pi: ExtensionAPI, currentClient: () => IdeClient | null): void {
	pi.registerTool({
		name: "read_editor_buffer", label: "read editor buffer",
		description: "Read a loaded ordinary editor buffer, including unsaved text, without saving. Offsets and limits are in lines. Use read for disk or read_ide_draft for review drafts.",
		parameters: objectSchema({ path: pathField, offset: positive, limit: { ...positive, maximum: 200 } }, ["path"]),
		async execute(_id, params, signal, _update, ctx) {
			const client = requireTool(currentClient, "readEditorBuffer");
			const input = params as { path: string; offset?: number; limit?: number };
			const path = location({ path: input.path, line: 1 }, ctx.cwd).path;
			signal?.throwIfAborted();
			const snapshot = decodeEditor<{ path: string; modified: boolean; revision: string; offset: number; totalLines: number;
				nextOffset?: number; clippedLine?: boolean; text: string }>(await client.callTool("readEditorBuffer", { ...input, path }, MAX_EDITOR_TIMEOUT_MS));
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
		promptGuidelines: ["Use reveal_file when the user asks to see a location or a jump directly helps. Do not reveal after every edit or ask permission in chat: the tool owns confirmation."],
		parameters: objectSchema(locationFields, ["path", "line"]),
		async execute(_id, params, signal, _update, ctx) {
			const client = requireTool(currentClient, "revealFile");
			const stop = location(params as Location, ctx.cwd);
			signal?.throwIfAborted();
			if (!walkthrough.covers(stop.path) && !await permitted(ctx, settings(ctx.cwd).auto, "Reveal file in the editor?", target(stop, ctx.cwd), signal)) {
				return textResult("Reveal declined. The editor did not navigate. Do not retry unless the user asks.");
			}
			if (currentClient() !== client) throw new Error("The editor connection changed before the reveal.");
			expectEditor(await client.callTool("revealFile", stop, MAX_EDITOR_TIMEOUT_MS), "FILE_REVEALED");
			return textResult(`Revealed ${target(stop, ctx.cwd)}.`);
		},
	});
	pi.registerTool({
		name: "start_walkthrough", label: "start walkthrough",
		description: "Open the first stop of a user-paced walkthrough with a short note per location.",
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
			const preferences = settings(ctx.cwd);
			const preview = stops.map((stop, index) => `${index + 1}. ${target(stop, ctx.cwd)}`).join("\n");
			const body = `Allow reveals anywhere in these files while this walkthrough is active?\n\n${preview}`;
			if (!await permitted(ctx, preferences.auto, `Start walkthrough: ${title}?`, body, signal)) {
				return textResult("Walkthrough declined. Do not retry unless the user asks.");
			}
			if (currentClient() !== client) throw new Error("The editor connection changed before the walkthrough.");
			const id = randomUUID();
			navigationInFlight = true;
			try {
				expectEditor(await client.callTool("startWalkthrough", { id, title, stops, show_notes: preferences.editorNotes }, MAX_EDITOR_TIMEOUT_MS), "WALKTHROUGH_STARTED");
			} finally {
				navigationInFlight = false;
			}
			if (!preferences.auto && currentClient() === client) walkthrough.approve(id, stops);
			return walkthrough.arrival({ id, stop: stops[0], total: stops.length });
		},
	});
	pi.registerTool({
		name: "navigate_walkthrough", label: "navigate walkthrough",
		description: "Move to the next or previous stop, or end the active walkthrough. Use only when the user asks to do so; questions about a stop do not move it.",
		parameters: objectSchema({ action: { type: "string", enum: ["next", "back", "end"] } }, ["action"]),
		async execute(_id, params, signal) {
			const client = requireTool(currentClient, "navigateWalkthrough");
			const { action } = params as { action: string };
			signal?.throwIfAborted();
			let result: string;
			navigationInFlight = true;
			try {
				result = expectEditor(await client.callTool("navigateWalkthrough", { action }, MAX_EDITOR_TIMEOUT_MS), "WALKTHROUGH_MOVED", "WALKTHROUGH_BOUNDARY");
			} finally {
				navigationInFlight = false;
			}
			if (result === "WALKTHROUGH_BOUNDARY") return textResult("No walkthrough stop in that direction.");
			if (action === "end") return textResult("Walkthrough ended.");
			return walkthrough.arrival();
		},
	});
}
