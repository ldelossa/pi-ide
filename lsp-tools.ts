import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { setTimeout as delay } from "node:timers/promises";
import { IdeRequestError, type IdeClient } from "./client.ts";
import { decodeEditor, objectSchema, pathField, positive, requireTool, textResult } from "./editor-tools.ts";
import type { Reviews } from "./reviews.ts";

type Position = { line: number; character: number };
type TextEdit = { range: { start: Position; end: Position }; newText: string; annotationId?: string };
type Encoding = "utf-8" | "utf-16" | "utf-32";
type EditResult = { status: "stage"; path: string; sha256: string; edits: TextEdit[]; changeAnnotations?: unknown }
	| { status: "inspect_only"; reason: string; edit: unknown }
	| { status: "no_edit" };
type Server = { id: number; name: string; readiness?: "initializing" | "indexing" | "ready" | "unknown"; progress?: string };
type Reply = {
	server?: Server; positionEncoding?: Encoding; truncated?: boolean; retryable?: boolean; result: unknown;
	navigationTargets?: Record<string, { path: string; line: number; column?: number }>;
	navigationTargetsTruncated?: boolean;
};

const LSP_TIMEOUT_MS = 6500;
const MAX_SOURCE_BYTES = 1024 * 1024;
const MAX_PROPOSAL_BYTES = 2 * 1024 * 1024;

function lineTable(text: string): { start: number; length: number }[] {
	let start = 0;
	const lines: { start: number; length: number }[] = [];
	for (const match of text.matchAll(/\r\n|\n/g)) {
		const end = match.index!;
		lines.push({ start, length: end - start });
		start = end + match[0].length;
	}
	lines.push({ start, length: text.length - start });
	return lines;
}

function positionOffset(text: string, lines: ReturnType<typeof lineTable>, pos: Position, encoding: Encoding): number {
	if (!pos || !Number.isSafeInteger(pos.line) || !Number.isSafeInteger(pos.character) || pos.line < 0 || pos.character < 0) {
		throw new Error("Invalid LSP edit position.");
	}
	const l = lines[pos.line];
	if (!l) throw new Error("LSP edit refers to a line past the source snapshot.");
	const line = text.slice(l.start, l.start + l.length);
	let index = 0;
	let units = 0;
	for (const codepoint of line) {
		if (units === pos.character) return l.start + index;
		units += encoding === "utf-8" ? Buffer.byteLength(codepoint) : encoding === "utf-16" ? codepoint.length : 1;
		index += codepoint.length;
		if (units > pos.character) throw new Error("LSP edit splits a Unicode character.");
	}
	if (units !== pos.character) throw new Error("LSP edit column is outside the source snapshot.");
	return l.start + index;
}

export function applyLspTextEdits(base: string, edits: TextEdit[], encoding: Encoding): string {
	if (encoding !== "utf-8" && encoding !== "utf-16" && encoding !== "utf-32") throw new Error("Unknown LSP position encoding.");
	if (!Array.isArray(edits) || edits.length > 4000) throw new Error("Invalid or oversized LSP text edit list.");
	const bom = base.startsWith("\ufeff") ? "\ufeff" : "";
	const text = base.slice(bom.length);
	const lines = lineTable(text);
	const dos = text.includes("\r\n") && !/(^|[^\r])\n/.test(text);
	const normalized = edits.map((edit, order) => {
		if (!edit?.range || typeof edit.newText !== "string" || edit.newText.includes("\0") || Buffer.from(edit.newText).toString() !== edit.newText) {
			throw new Error("Invalid LSP replacement text.");
		}
		const start = positionOffset(text, lines, edit.range.start, encoding);
		const end = positionOffset(text, lines, edit.range.end, encoding);
		if (start > end) throw new Error("LSP edit has a reversed range.");
		return { start, end, order, replacement: dos ? edit.newText.replace(/\r?\n/g, "\r\n") : edit.newText };
	}).sort((a, b) => a.start - b.start || a.order - b.order);
	const out = [bom];
	let offset = 0;
	for (const edit of normalized) {
		if (edit.start < offset) throw new Error("LSP edits overlap; nothing was staged.");
		out.push(text.slice(offset, edit.start), edit.replacement);
		offset = edit.end;
	}
	out.push(text.slice(offset));
	const proposal = out.join("");
	if (Buffer.byteLength(proposal) > MAX_PROPOSAL_BYTES) throw new Error("LSP review proposal exceeds 2 MiB.");
	return proposal;
}

// Only poll the editor's local status snapshot, never the semantic query. Pin
// both identities so a restart or reconnect cannot silently switch the target.
async function waitReady(client: IdeClient, path: string, id: number | undefined, timeout: number,
	signal: AbortSignal | undefined, progress: (text: string) => void) {
	if (!Number.isInteger(timeout) || timeout < 1 || timeout > 30000) throw new Error("timeout_ms must be between 1 and 30000.");
	const deadline = AbortSignal.timeout(timeout);
	const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
	let last: Server | undefined;
	let shown: string | undefined;
	try {
		for (;;) {
			stop.throwIfAborted();
			const reply = await client.callTool("lspRequest", { operation: "servers", path }, LSP_TIMEOUT_MS, stop);
			stop.throwIfAborted();
			const { result } = decodeEditor<{ result: Server[] }>(reply);
			if (!Array.isArray(result)) throw new Error("Invalid LSP server list.");
			if (id === undefined && result.length > 1) throw new Error("Multiple attached servers. Select server_id from lsp_servers.");
			const server = id === undefined ? result[0] : result.find((entry) => entry.id === id);
			if (!server) throw new Error("Language server is not attached. Check lsp_servers.");
			id = server.id;
			const { name, readiness = "unknown", progress: task } = server;
			last = { id, name, readiness, progress: task };
			if (readiness !== "initializing" && readiness !== "indexing") {
				return textResult(JSON.stringify({ server: last, status: readiness }));
			}
			const update = `${name}: ${readiness}${task ? ` (${task})` : ""}`;
			if (shown !== update) progress(update);
			shown = update;
			await delay(400, undefined, { signal: stop });
		}
	} catch (error) {
		signal?.throwIfAborted();
		if (!deadline.aborted) throw error;
		return textResult(JSON.stringify({ server: last, status: "timeout", timeout_ms: timeout }));
	}
}

const NAVIGATION_GUIDANCE = "For LSP results, use navigationTargets for reveal_file or walkthrough stops. Keys point to raw ranges (JSON Pointer); copy the matching path, line and optional column unchanged. Raw LSP lines and characters are zero-based and encoding-dependent. Never guess a byte column. If no target is provided, verify the file and use the 1-based line only.";

const point = {
	line: { ...positive, description: "1-based line of the symbol in the editor buffer" },
	column: { ...positive, description: "1-based UTF-8 byte column of the symbol in the editor buffer" },
};
const rangeEnd = {
	end_line: { ...positive, description: "1-based end line; defaults to line" },
	end_column: { ...positive, description: "1-based end byte column, exclusive; defaults to column" },
};
const item = { ...positive, description: "Item number, only if a previous hierarchy result asks you to choose" };
const descriptions: Record<string, { purpose: string; at?: "point" | "range"; extra?: Record<string, object>; required?: string[]; edit?: boolean }> = {
	servers: { purpose: "List attached servers, readiness, observed progress and supported operations." },
	wait_ready: { purpose: "Wait once for an initializing or indexing server. Returns immediately on ready or unknown. Never repeats a query.",
		extra: { timeout_ms: { ...positive, maximum: 30000, description: "Wait budget in milliseconds (default 10000)" } } },
	definition: { at: "point", purpose: "Find the definition of a symbol." },
	declaration: { at: "point", purpose: "Find the declaration of a symbol." },
	type_definition: { at: "point", purpose: "Find the definition of the symbol's type." },
	implementation: { at: "point", purpose: "Find implementations of a symbol or interface." },
	references: { at: "point", purpose: "Find references to this exact symbol, rather than text matches.", extra: { include_declaration: { type: "boolean" } } },
	hover: { at: "point", purpose: "Get a symbol's semantic type and documentation." },
	document_highlights: { at: "point", purpose: "Find semantic occurrences of a symbol within the open file." },
	document_symbols: { purpose: "List the semantic outline of the open file." },
	workspace_symbols: { purpose: "Search for symbols across the attached server's workspace.", extra: { query: { type: "string", maxLength: 300 } }, required: ["query"] },
	incoming_calls: { at: "point", purpose: "Find callers of the selected symbol through the server's call hierarchy.", extra: { item } },
	outgoing_calls: { at: "point", purpose: "Find callees of the selected symbol through the server's call hierarchy.", extra: { item } },
	supertypes: { at: "point", purpose: "Find direct supertypes through the server's type hierarchy.", extra: { item } },
	subtypes: { at: "point", purpose: "Find direct subtypes through the server's type hierarchy.", extra: { item } },
	completion: { at: "point", purpose: "Inspect possible completions at a location. Does not insert anything." },
	signature_help: { at: "point", purpose: "Inspect expected parameters at a call site." },
	prepare_rename: { at: "point", purpose: "Ask whether the symbol can be renamed and get its range and placeholder." },
	rename: { at: "point", purpose: "Compute a semantic rename. Stage only supported single-file edits for review; report multi-file edits without writing.", extra: { new_name: { type: "string", minLength: 1, maxLength: 300 } }, required: ["new_name"], edit: true },
	code_actions: { at: "range", purpose: "List available code actions without applying them. Supported actions return an ID for lsp_stage_code_action." },
	stage_code_action: { purpose: "Stage a previously listed code action's text edit for review. Never execute server commands.", extra: { action_id: { type: "string", minLength: 1 } }, required: ["action_id"], edit: true },
	format: { purpose: "Stage language-server formatting of the open saved file for editor review.", edit: true },
	range_format: { at: "range", purpose: "Stage language-server formatting of a range for editor review.", required: ["end_line", "end_column"], edit: true },
};

export const lspToolRequirements = Object.entries(descriptions).map(([operation, def]) => ({
	name: `lsp_${operation}`, needsReview: Boolean(def.edit),
}));

export function registerLspTools(pi: ExtensionAPI, reviews: Reviews, currentClient: () => IdeClient | null): void {
	for (const [operation, def] of Object.entries(descriptions)) {
		pi.registerTool({
			name: `lsp_${operation}`, label: `LSP ${operation.replaceAll("_", " ")}`,
			description: `${def.purpose} Requires a loaded file with an attached language server.`,
			promptGuidelines: operation === "wait_ready" ? [
				"LSP results flagged retryable can be incomplete, even if empty. Prefer independent work during indexing. If needed, call lsp_wait_ready once with the same path and server_id, then retry the query at most once. Unknown readiness is not ready, and a timeout does not imply indexing. If still uncertain, use text search or report the limitation. Never loop or repeat a staged edit.",
			] : !def.edit && !["servers", "completion", "signature_help", "code_actions"].includes(operation)
				? [NAVIGATION_GUIDANCE] : undefined,
			parameters: objectSchema({
				path: pathField, ...(operation === "servers" ? {} : { server_id: { ...positive, description: "Select the attached server when multiple support this operation" } }),
				...(def.at ? point : {}), ...(def.at === "range" ? rangeEnd : {}), ...def.extra,
			}, ["path", ...(def.at ? ["line", "column"] : []), ...(def.required ?? [])]),
			async execute(_id, arguments_, signal, update, ctx) {
				const client = requireTool(currentClient, "lspRequest");
				const args = arguments_ as Record<string, unknown>;
				if (typeof args.path !== "string" || !args.path.trim() || /[\x00-\x1f\x7f]/.test(args.path)) throw new Error("Expected a source file path.");
				const path = resolve(ctx.cwd, args.path);
				signal?.throwIfAborted();
				if (operation === "wait_ready") {
					return waitReady(client, path, args.server_id as number | undefined, (args.timeout_ms ?? 10000) as number,
						signal, (text) => update?.(textResult(text)));
				}
				let response: Reply;
				try {
					response = decodeEditor<Reply>(await client.callTool("lspRequest", { ...args, path, operation }, LSP_TIMEOUT_MS, signal));
				} catch (error) {
					if (error instanceof IdeRequestError && (error.data as { reason?: string } | undefined)?.reason === "timeout") {
						throw new Error(`${error.message}. ${JSON.stringify(error.data)}`);
					}
					throw error;
				}
				signal?.throwIfAborted();
				if (!def.edit || response.retryable) return textResult(JSON.stringify(response));
				const edit = response.result as EditResult;
				if (edit?.status === "no_edit") return textResult("The language server did not return any text edits.");
				if (edit?.status === "inspect_only") return textResult(`Nothing staged or written. ${edit.reason}.\n${JSON.stringify(edit.edit)}`);
				if (edit?.status !== "stage" || edit.path !== path || !/^[0-9a-f]{64}$/.test(edit.sha256) || !response.positionEncoding) {
					throw new Error("Invalid LSP review proposal.");
				}
				if (currentClient() !== client || !client.supportsReviews) throw new Error("A connected editor with staged review support is required to apply LSP edits.");
				reviews.assertWritable(path);
				if (reviews.getDraft(path)) throw new Error("Resolve the current review before staging an LSP edit for this file.");
				const info = await stat(path);
				if (!info.isFile() || info.size > MAX_SOURCE_BYTES) throw new Error("LSP review requires a saved UTF-8 file of at most 1 MiB.");
				const base = await readFile(path);
				const source = base.toString("utf8");
				if (base.includes(0) || !Buffer.from(source).equals(base) || createHash("sha256").update(base).digest("hex") !== edit.sha256) {
					throw new Error("Saved source changed or is not UTF-8. Nothing was staged.");
				}
				const proposal = applyLspTextEdits(source, edit.edits, response.positionEncoding);
				if (source === proposal) return textResult("The language server proposed no change to the saved text.");
				await reviews.stage(client, ctx.ui, path, base, proposal, undefined, signal);
				return textResult(`LSP proposal for ${path} is pending IDE review. Nothing written yet.${edit.changeAnnotations ? `\nLanguage-server change annotations: ${JSON.stringify(edit.changeAnnotations)}` : ""}`);
			},
		});
	}
}
