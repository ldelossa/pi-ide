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

export class Walkthrough {
	private active?: ActiveStop;
	private seen = new Set<string>();

	private readonly pi: ExtensionAPI;

	constructor(pi: ExtensionAPI) {
		this.pi = pi;
	}

	reset(): void {
		this.active = undefined;
		this.seen.clear();
	}

	update(params: unknown): void {
		if (!params || typeof params !== "object") return;
		const value = params as Partial<ActiveStop> & { ended?: boolean };
		if (typeof value.id !== "string") return;
		if (value.ended) {
			if (this.active?.id === value.id) this.reset();
			return;
		}
		if (typeof value.title !== "string" || typeof value.path !== "string" || typeof value.note !== "string" ||
			typeof value.index !== "number" || typeof value.total !== "number" || typeof value.line !== "number") return;
		if (this.active?.id !== value.id) this.seen.clear();
		const stop = this.active = value as ActiveStop;
		const key = `${stop.id}:${stop.index}`;
		if (this.seen.has(key)) return;
		this.seen.add(key);
		// A user-visible custom message is persisted in the session. A stop is not a new prompt.
		this.pi.sendMessage({
			customType: "pi-ide.walkthrough-note", display: true,
			content: `${stop.title} (${stop.index}/${stop.total}) · ${target(stop)}\n${stop.note}`,
			details: { editorNoteShown: stop.noteShown },
		}, { triggerTurn: false, deliverAs: "steer" });
	}

	context(): string | null {
		if (!this.active) return null;
		return `<ide_walkthrough>\nThe active stop is separate from the editor cursor. Do not advance unless the user asks.\n${JSON.stringify(this.active).replaceAll("<", "\\u003c")}\n</ide_walkthrough>`;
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

export function registerNavigationTools(pi: ExtensionAPI, currentClient: () => IdeClient | null): void {
	pi.registerTool({
		name: "reveal_file", label: "reveal file",
		description: "Show one file location in the connected editor. Does not edit the file or advance a walkthrough.",
		promptGuidelines: ["Use reveal_file when the user asks to see a location or a jump directly helps. Do not reveal after every edit or ask permission in chat: the tool owns confirmation."],
		parameters: objectSchema(locationFields, ["path", "line"]),
		async execute(_id, params, signal, _update, ctx) {
			const client = requireTool(currentClient, "revealFile");
			const stop = location(params as Location, ctx.cwd);
			if (!await permitted(ctx, settings(ctx.cwd).auto, "Reveal file in the editor?", target(stop, ctx.cwd), signal)) {
				return textResult("Reveal declined. The editor did not navigate. Do not retry unless the user asks.");
			}
			if (currentClient() !== client) throw new Error("The editor connection changed before the reveal.");
			expectEditor(await client.callTool("revealFile", stop, MAX_EDITOR_TIMEOUT_MS), "FILE_REVEALED");
			return textResult(`Revealed ${target(stop, ctx.cwd)}.`);
		},
	});
	pi.registerTool({
		name: "start_walkthrough", label: "start walkthrough",
		description: "Start a user-paced tour with an ordered list of file locations and a short explanation for each. Does not advance automatically.",
		parameters: objectSchema({
			title: { type: "string", minLength: 1, maxLength: 180 },
			stops: { type: "array", minItems: 1, maxItems: 20, items: objectSchema({ ...locationFields,
				note: { type: "string", minLength: 1, maxLength: 1000 },
			}, ["path", "line", "note"]) },
		}, ["title", "stops"]),
		async execute(_id, params, signal, _update, ctx) {
			const client = requireTool(currentClient, "startWalkthrough");
			if (!client.supportsTool("navigateWalkthrough")) throw new Error("This editor cannot navigate a walkthrough.");
			const input = params as { title: string; stops: Stop[] };
			const title = walkText(input.title, 180, "a title");
			if (!Array.isArray(input.stops) || input.stops.length < 1 || input.stops.length > 20) throw new Error("Use 1–20 walkthrough stops.");
			const stops = input.stops.map((stop) => ({ ...location(stop, ctx.cwd), note: walkText(stop.note, 1000, "a stop note") }));
			const preferences = settings(ctx.cwd);
			const preview = stops.map((stop, index) => `${index + 1}. ${target(stop, ctx.cwd)}`).join("\n");
			if (!await permitted(ctx, preferences.auto, `Start walkthrough: ${title}?`, preview, signal)) {
				return textResult("Walkthrough declined. Do not retry unless the user asks.");
			}
			if (currentClient() !== client) throw new Error("The editor connection changed before the walkthrough.");
			expectEditor(await client.callTool("startWalkthrough", { id: randomUUID(), title, stops, show_notes: preferences.editorNotes }, MAX_EDITOR_TIMEOUT_MS), "WALKTHROUGH_STARTED");
			return textResult(`Started ${title} at stop 1 of ${stops.length}. The user controls when to move.`);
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
			const result = expectEditor(await client.callTool("navigateWalkthrough", { action }, MAX_EDITOR_TIMEOUT_MS), "WALKTHROUGH_MOVED", "WALKTHROUGH_BOUNDARY");
			return textResult(result === "WALKTHROUGH_BOUNDARY" ? "No walkthrough stop in that direction." : action === "end" ? "Walkthrough ended." : "Moved to the requested walkthrough stop.");
		},
	});
}
