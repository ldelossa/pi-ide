import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, open, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	withFileMutationQueue,
	type ExtensionAPI,
	type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { type IdeClient, type McpResult } from "./client.ts";

type Review = {
	id: string;
	path: string;
	base: Buffer | null;
	proposal: string;
	revision?: string;
	ended: AbortController;
	client: IdeClient;
	ui: ExtensionUIContext;
	resolving: boolean;
};

const IDE_TIMEOUT_MS = 3000;
const MAX_PREVIEW_CHARS = 3500;
const MAX_CONTEXT_CHARS = 16000;
const MAX_RECOVERY_DRAFTS = 8;
const REVIEW_ENDED = "The IDE review ended while this request was active. Do not reopen it or try another write until the user follows up";
const STALE_BASE = "the original file changed on disk after the review opened";

type WriteBlock = { reason: string; saved?: boolean };

class StaleReviewBaseError extends Error {}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function readBase(path: string): Promise<Buffer | null> {
	try {
		const bytes = await readFile(path);
		if (bytes.includes(0) || !Buffer.from(bytes.toString("utf8")).equals(bytes)) {
			throw new Error(`Cannot review ${path}: it is not UTF-8 text.`);
		}
		return bytes;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

function expectMarker(result: McpResult, marker: string): void {
	if (result?.content?.[0]?.text !== marker) {
		throw new Error(result?.content?.[0]?.text ?? `Expected ${marker} from the IDE`);
	}
}

export class Reviews {
	private byPath = new Map<string, Review>();
	private byId = new Map<string, Review>();
	private blockedPaths = new Map<string, WriteBlock>();
	private recoveryDrafts = new Map<string, string>();
	private discards: string[] = [];
	private userTimestamp?: number;

	constructor(private onChange: () => void) {}

	get size(): number { return this.byId.size; }

	private forget(review: Review): void {
		this.byPath.delete(review.path);
		this.byId.delete(review.id);
		this.onChange();
	}

	disconnect(client: IdeClient): void {
		for (const review of this.byId.values()) {
			if (review.client !== client || review.resolving) continue;
			this.end(review);
			this.forget(review);
			this.closeTab(review);
		}
	}

	private closeTab(review: Review): void {
		void review.client.callTool("close_tab", { tab_name: review.id }, IDE_TIMEOUT_MS).catch(() => {});
	}

	getDraft(path: string): Review | undefined {
		return this.byPath.get(path);
	}

	hasReadableDraft(path: string): boolean {
		return this.byPath.has(path) || this.recoveryDrafts.has(path);
	}

	assertWritable(path: string): void {
		const block = this.blockedPaths.get(path);
		if (block) throw new Error(block.reason);
	}

	resetConversation(): void {
		this.blockedPaths.clear();
		this.recoveryDrafts = new Map();
		this.discards = [];
		this.userTimestamp = undefined;
	}

	private end(review: Review, reason = REVIEW_ENDED): WriteBlock {
		const block = { reason };
		this.blockedPaths.set(review.path, block);
		review.ended.abort();
		return block;
	}

	private ensureActive(review: Review): void {
		if (this.byId.get(review.id) !== review || review.ended.signal.aborted) {
			throw new Error("The IDE review already ended. Do not reopen it unless the user asks again.");
		}
	}

	private async fetchDraft(review: Review): Promise<{ revision?: string; text: string }> {
		if (!review.client.supportsDrafts) return { text: review.proposal };
		this.ensureActive(review);
		const result = await review.client.callTool("getReviewDraft", { tab_name: review.id }, IDE_TIMEOUT_MS);
		expectMarker(result, "DIFF_DRAFT");
		const revision = result.content[1]?.text;
		const text = result.content[2]?.text;
		if (typeof revision !== "string" || typeof text !== "string") throw new Error("Invalid IDE draft snapshot");
		this.ensureActive(review);
		return { revision, text };
	}

	async readDraft(path: string): Promise<string> {
		const review = this.byPath.get(path);
		if (review) return (await this.fetchDraft(review)).text;
		const recovered = this.recoveryDrafts.get(path);
		if (recovered !== undefined) return recovered;
		throw new Error(`No pending or recovered IDE draft for ${path}; use read for the file on disk.`);
	}

	async context(userTimestamp: number | undefined): Promise<string | null> {
		if (userTimestamp !== undefined && userTimestamp !== this.userTimestamp) {
			this.blockedPaths.clear();
			this.userTimestamp = userTimestamp;
		}
		// A response already in flight at acceptance may still contain a write
		// based on the old proposal. Only a fresh model request after commit
		// can start a new review. Rejections and failed saves stay locked.
		const saved: string[] = [];
		for (const [path, block] of this.blockedPaths) {
			if (block.saved && !this.byPath.has(path)) {
				this.blockedPaths.delete(path);
				saved.push(path);
			}
		}
		if (!saved.length && this.byId.size === 0 && this.discards.length === 0 && this.recoveryDrafts.size === 0) return null;
		const open = [...this.byId.values()];
		const freshness = new Set<string>();
		await Promise.all(open.map(async (review) => {
			if (review.resolving || !review.client.supportsDrafts) return;
			try {
				const draft = await this.fetchDraft(review);
				review.proposal = draft.text;
				review.revision = draft.revision;
				freshness.add(review.id);
			} catch { /* Leave the previous revision in place, so it cannot silently replace a newer draft. */ }
		}));
		const intro = "<ide_reviews>\nPending proposals are not on disk. Use edit to revise the visible draft, or read_ide_draft for exact current text. The editor checks for newer edits when applying a revision. Do not bypass review with shell writes or reopen a discarded review unless the user asks.\n";
		let context = intro;
		for (const path of saved) {
			const entry = JSON.stringify({ path, status: "approved and saved; read the saved file before proposing further edits" }).replaceAll("<", "\\u003c") + "\n";
			if (context.length + entry.length > MAX_CONTEXT_CHARS) break;
			context += entry;
		}
		if (this.discards.length) context += `Recently discarded (nothing saved): ${JSON.stringify(this.discards).replaceAll("<", "\\u003c")}\n`;
		const recoverable = [...this.recoveryDrafts.keys()].reverse().filter((path) => !this.byPath.has(path));
		if (recoverable.length) {
			context += "Recovered IDE drafts were not saved because the original changed on disk. Use read_ide_draft for the recovered proposal and read for the current file. If the user follows up asking to retry, reconcile the two and stage a new review. Do not retry on your own.\n";
			for (const path of recoverable) {
				const entry = `${JSON.stringify({ path, status: "save conflict; draft retained" }).replaceAll("<", "\\u003c")}\n`;
				if (context.length + entry.length > MAX_CONTEXT_CHARS) break;
				context += entry;
			}
		}
		for (const review of this.byId.values()) {
			const preview = review.proposal.slice(0, MAX_PREVIEW_CHARS);
			const entry = `${JSON.stringify({
				path: review.path,
				status: review.resolving ? "saving" : "pending review",
				liveDraft: freshness.has(review.id),
				draftStart: preview,
				...(preview.length < review.proposal.length ? { truncated: true } : {}),
			}).replaceAll("<", "\\u003c")}\n`;
			if (context.length + entry.length > MAX_CONTEXT_CHARS) {
				context += "More reviews are pending.\n";
				break;
			}
			context += entry;
		}
		return `${context}</ide_reviews>`;
	}

	private async update(review: Review, proposal: string, signal?: AbortSignal): Promise<void> {
		let revision = review.revision;
		const { client, id, path, ui } = review;
		if (client.supportsDrafts && revision === undefined) throw new Error("The IDE draft version is unavailable; read it again before revising.");
		const requestSignal = signal ? AbortSignal.any([signal, review.ended.signal]) : review.ended.signal;
		while (true) {
			this.ensureActive(review);
			requestSignal.throwIfAborted();
			const result = await client.callTool("updateDiff", {
				tab_name: id, new_file_contents: proposal,
				...(revision !== undefined ? { expected_revision: revision } : {}),
			}, IDE_TIMEOUT_MS);
			this.ensureActive(review);
			const nextRevision = result?.content?.[1]?.text;
			if (result?.content?.[0]?.text !== "DIFF_STALE") {
				expectMarker(result, "DIFF_UPDATED");
				if (client.supportsDrafts && typeof nextRevision !== "string") throw new Error("IDE did not return an updated draft version");
				review.proposal = proposal;
				review.revision = nextRevision;
				return;
			}
			if (typeof nextRevision !== "string") throw new Error("IDE did not identify the newer draft");
			const keep = "Keep my edits";
			const rework = "Revise my latest draft instead";
			const replace = "Replace with Pi's revision";
			const choice = await ui.select(`You changed ${path} while Pi was working. What should Pi do?`,
				[keep, rework, replace], { signal: requestSignal });
			this.ensureActive(review);
			requestSignal.throwIfAborted();
			if (choice === replace) {
				// This approval only permits replacing the version returned in this conflict.
				revision = nextRevision;
				continue;
			}
			if (choice === rework) {
				throw new Error("User chose to revise the latest draft instead. Read it and adapt the requested change without replacing their edits.");
			}
			const reason = "User kept their draft unchanged. Do not retry this revision unless they ask again.";
			this.blockedPaths.set(path, { reason });
			throw new Error(reason);
		}
	}

	async stage(client: IdeClient, ui: ExtensionUIContext, path: string, base: Buffer | null, proposal: string,
		expected: Review | undefined, signal?: AbortSignal): Promise<void> {
		this.assertWritable(path);
		signal?.throwIfAborted();
		if (!client.isConnected()) throw new Error("IDE disconnected; nothing was written.");
		if (proposal.includes("\0")) throw new Error("Cannot review text containing NUL bytes.");
		const existing = this.byPath.get(path);
		if (existing !== expected) throw new Error("The review changed while preparing this edit; inspect the current draft or file and try again.");
		if (existing) {
			if (existing.client !== client || existing.resolving) {
				throw new Error(`Review for ${path} is being resolved; try again after it finishes.`);
			}
			if (!client.supportsDrafts && proposal === existing.proposal) return;
			if (!client.supportsReviews) {
				throw new Error("This editor cannot update an open diff. Upgrade the editor plugin, or close the pending diff before proposing a replacement.");
			}
			return this.update(existing, proposal, signal);
		}

		const review: Review = { id: `pi-${randomUUID()}`, path, base, proposal, client, ui, resolving: false, ended: new AbortController() };
		this.byId.set(review.id, review);
		this.byPath.set(path, review);
		const args = { old_file_path: path, new_file_path: path, new_file_contents: proposal, tab_name: review.id };
		if (client.supportsReviews) {
			try {
				const result = await client.callTool("openReview", {
					...args, old_file_contents: base?.toString("utf8") ?? "",
					...(client.supportsTool("refreshReview") ? { refresh_after_save: true } : {}),
				}, IDE_TIMEOUT_MS);
				expectMarker(result, "DIFF_OPENED");
				review.revision = result.content[1]?.text;
			} catch (error) {
				if (!review.resolving && this.byId.has(review.id)) {
					this.forget(review);
					this.closeTab(review);
					throw error;
				}
				if (!review.resolving) throw error;
			}
		} else {
			// The legacy RPC only acknowledges when the user resolves the diff.
			void client.callTool("openDiff", args).then((result) => {
				this.resolve(client, review.id, result?.content?.[0]?.text, result?.content?.[1]?.text);
				this.closeTab(review);
			}).catch((error) => {
				if (!this.byId.has(review.id)) return;
				this.forget(review);
				ui.notify(`IDE review failed for ${path}: ${errorMessage(error)}. Nothing was written.`, "warning");
			});
		}
		this.onChange();
	}

	onNotification(client: IdeClient, params: unknown): void {
		if (!client.supportsReviews || !params || typeof params !== "object") return;
		const { tab_name, status, text } = params as { tab_name?: unknown; status?: unknown; text?: unknown };
		if (typeof tab_name === "string") this.resolve(client, tab_name, status, text);
	}

	private resolve(client: IdeClient, id: string, status: unknown, acceptedText: unknown): void {
		const review = this.byId.get(id);
		if (!review || review.client !== client || review.resolving) return;
		if (status !== "FILE_SAVED" || typeof acceptedText !== "string") {
			this.end(review);
			if (status === "DIFF_REJECTED") this.recoveryDrafts.delete(review.path);
			this.forget(review);
			if (status === "DIFF_REJECTED") {
				this.discards = [review.path, ...this.discards.filter((path) => path !== review.path)].slice(0, 8);
				review.ui.notify(`Review discarded: ${review.path}. Tell Pi what didn't work, or keep going.`, "info");
			} else {
				review.ui.notify(`Invalid IDE review result: ${review.path}. Nothing was written.`, "warning");
			}
			return;
		}
		review.resolving = true;
		const block = this.end(review, "The IDE accepted this review during the request. This revision is stale. Wait for the save, then read the saved file before proposing further edits");
		void this.commit(review, acceptedText, block);
	}

	private async commit(review: Review, text: string, block: WriteBlock): Promise<void> {
		const { path, base, ui } = review;
		const recoveryDrafts = this.recoveryDrafts;
		try {
			await withFileMutationQueue(path, async () => {
				if (text.includes("\0")) throw new Error("Accepted text contains NUL bytes");
				const stale = () => new StaleReviewBaseError(STALE_BASE);
				if (base === null) {
					await mkdir(dirname(path), { recursive: true });
					await writeFile(path, text, { encoding: "utf8", flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
						throw error.code === "EEXIST" ? stale() : error;
					});
					return;
				}
				const file = await open(path, "r+").catch((error: NodeJS.ErrnoException) => {
					throw error.code === "ENOENT" ? stale() : error;
				});
				try {
					if (!(await file.readFile()).equals(base)) throw stale();
					const bytes = Buffer.from(text);
					for (let offset = 0; offset < bytes.length;) {
						const { bytesWritten } = await file.write(bytes, offset, bytes.length - offset, offset);
						if (bytesWritten === 0) throw new Error("write made no progress");
						offset += bytesWritten;
					}
					await file.truncate(bytes.length);
				} finally {
					await file.close();
				}
			});
			block.saved = true;
			if (this.recoveryDrafts === recoveryDrafts) this.discards = this.discards.filter((item) => item !== path);
			recoveryDrafts.delete(path);
			// The write already succeeded. Never report a refresh failure as a
			// failed save, or replay the write after a disconnect.
			if (review.client.supportsReviews && review.client.supportsTool("refreshReview")) {
				try {
					const reply = await review.client.callTool("refreshReview", { tab_name: review.id }, IDE_TIMEOUT_MS);
					const marker = reply.content?.[0]?.text;
					if (marker !== "REVIEW_REFRESHED" && marker !== "REVIEW_UNLOADED") {
						throw new Error("the editor buffer may have changed");
					}
				} catch (error) {
					ui.notify(`Saved IDE review: ${path}. Could not confirm editor refresh: ${errorMessage(error)}. Check the buffer before continuing.`, "warning");
					return;
				}
			}
			ui.notify(`Saved IDE review: ${path}`, "info");
		} catch (error) {
			if (error instanceof StaleReviewBaseError) {
				// Keep the approved text (including any editor edits), not the cached proposal.
				recoveryDrafts.delete(path);
				recoveryDrafts.set(path, text);
				if (recoveryDrafts.size > MAX_RECOVERY_DRAFTS) {
					const oldest = recoveryDrafts.keys().next();
					if (!oldest.done) recoveryDrafts.delete(oldest.value);
				}
				// Update this turn's guard without re-blocking a newer user turn.
				block.reason = `Could not save the IDE review because ${STALE_BASE}. Nothing from the review was written. Use read_ide_draft to recover the accepted text. Wait for the user to ask before opening a new review`;
				ui.notify(`Could not save IDE review for ${path}: ${STALE_BASE}. Your file was not overwritten. The draft was kept; ask Pi to retry against the current file.`, "warning");
			} else {
				ui.notify(`Could not save IDE review for ${path}: ${errorMessage(error)}`, "error");
			}
		} finally {
			this.forget(review);
		}
	}
}

const REVIEW_GUIDELINE = "When connected to the IDE, edits and writes stage a proposal for review and do not immediately change the file on disk. Do not retry or use shell writes just to bypass review. A later edit to a pending file uses the staged draft as its base.";

function stagedResult(path: string) {
	return {
		content: [{ type: "text" as const, text: `Proposed change for ${path} is pending IDE review. Nothing written yet. You can discuss it or revise the draft without waiting.` }],
		details: undefined,
	};
}

export function registerReviewTools(pi: ExtensionAPI, reviews: Reviews, currentClient: () => IdeClient | null): void {
	const edit = createEditToolDefinition(process.cwd());
	const write = createWriteToolDefinition(process.cwd());
	const read = createReadToolDefinition(process.cwd(), { autoResizeImages: false });
	pi.registerTool({
		...edit,
		promptGuidelines: [...(edit.promptGuidelines ?? []), REVIEW_GUIDELINE],
		renderCall(args, theme, context) {
			// The stock preview always reads the file on disk. A follow-up edit
			// matches the staged draft instead, and Neovim shows the actual diff.
			return edit.renderCall!(args && currentClient()?.isConnected() ? { ...args, edits: [] } : args, theme, context);
		},
		async execute(id, params, signal, onUpdate, ctx) {
			const client = currentClient();
			const ide = client?.isConnected() ? client : null;
			let base: Buffer | null = null;
			let draft: Review | undefined;
			const preview = createEditToolDefinition(ctx.cwd, { operations: {
				access: async (path) => {
					reviews.assertWritable(path);
					if (!ide || !reviews.getDraft(path)) await access(path, constants.R_OK | constants.W_OK);
				},
				readFile: async (path) => {
					reviews.assertWritable(path);
					if (!ide) return readFile(path);
					draft = reviews.getDraft(path);
					base = draft ? draft.base : await readBase(path);
					if (draft) return Buffer.from(draft.proposal);
					if (!base) throw new Error(`File does not exist: ${path}`);
					return base;
				},
				writeFile: (path, proposal) => {
					reviews.assertWritable(path);
					return ide ? reviews.stage(ide, ctx.ui, path, base, proposal, draft, signal) : writeFile(path, proposal, "utf8");
				},
			} });
			const result = await preview.execute(id, params, signal, onUpdate, ctx);
			return ide ? stagedResult(params.path) : result;
		},
	});
	pi.registerTool({
		...write,
		promptGuidelines: [...(write.promptGuidelines ?? []), REVIEW_GUIDELINE],
		async execute(id, params, signal, onUpdate, ctx) {
			const client = currentClient();
			const ide = client?.isConnected() ? client : null;
			const preview = createWriteToolDefinition(ctx.cwd, { operations: {
				mkdir: async () => {},
				writeFile: async (path, proposal) => {
					reviews.assertWritable(path);
					if (!ide) {
						await mkdir(dirname(path), { recursive: true });
						signal?.throwIfAborted();
						return writeFile(path, proposal, "utf8");
					}
					const draft = reviews.getDraft(path);
					const base = draft ? draft.base : await readBase(path);
					await reviews.stage(ide, ctx.ui, path, base, proposal, draft, signal);
				},
			} });
			const result = await preview.execute(id, params, signal, onUpdate, ctx);
			return ide ? stagedResult(params.path) : result;
		},
	});
	pi.registerTool({
		name: "read_ide_draft",
		label: "read IDE draft",
		description: "Read a pending IDE proposal or a recovered draft from a save conflict (optional offset and limit), not the file on disk.",
		parameters: read.parameters,
		async execute(id, params, signal, onUpdate, ctx) {
			const reader = createReadToolDefinition(ctx.cwd, { autoResizeImages: false, operations: {
				access: async (path) => {
					if (!reviews.hasReadableDraft(path)) throw new Error(`No pending or recovered IDE draft for ${path}; use read for the file on disk.`);
				},
				readFile: async (path) => Buffer.from(await reviews.readDraft(path)),
			} });
			return reader.execute(id, params, signal, onUpdate, ctx);
		},
	});
}
