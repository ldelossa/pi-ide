import type { ReviewRange } from "./review-range.ts";
import { reviewBranchContext, reviewCommitContext, reviewHintContext } from "./review-explanation.ts";
import { reviewFileContext, type ReviewFileContext } from "./review-files.ts";

// branch: the All changes explanation, the combined scope's counterpart of commit prose.
export type ReviewGenerationKind = "commit" | "branch" | "hunk";
type Generate = (kind: ReviewGenerationKind, context: string, signal: AbortSignal) => Promise<string>;
type LoadFile = (ci: number, path: string, signal: AbortSignal) => Promise<ReviewFileContext>;
type Pending = { controller: AbortController; promise: Promise<string> };

function clean(raw: string): string {
	const text = raw.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").trim();
	if (!text || Buffer.byteLength(text) > 32768) throw new Error("Empty or oversized review response.");
	return text;
}

// Commit narrative and hunk hint are different outputs, not differently sized
// views of one answer. This owner keeps their caches and cancellation separate.
export class ReviewGeneration {
	private readonly commits = new Map<number, string>();
	private readonly hints = new Map<number, string>();
	private readonly pending = new Map<number, Pending>();
	private readonly files = new Map<string, ReviewFileContext>();
	private hintLifetime = new AbortController();
	private readonly stops: { ci: number; path: string }[];
	private readonly loadFile: LoadFile;
	private readonly range: ReviewRange;
	private readonly generate: Generate;

	constructor(range: ReviewRange, generate: Generate, loadFile?: LoadFile) {
		this.range = range;
		this.generate = generate;
		// Same order as Neovim: per-commit hunks, then All changes (ci 0).
		this.stops = [...range.commits.flatMap((c, ci) => c.hunks.map(h => ({ ci: ci + 1, path: h.path }))),
			...(range.all?.hunks ?? []).map(h => ({ ci: 0, path: h.path }))];
		this.loadFile = loadFile ?? ((ci, path, signal) =>
			reviewFileContext(range.root, ci === 0 ? range.all! : range.commits[ci - 1], path, signal));
	}

	commitCached(ci: number) { return this.commits.get(ci); }
	hintCached(index: number) { return this.hints.get(index); }

	private async file(ci: number, path: string, signal: AbortSignal) {
		const key = `${ci}:${path}`;
		let file = this.files.get(key);
		if (!file) {
			file = await this.loadFile(ci, path, signal);
			signal.throwIfAborted();
			this.files.set(key, file);
		}
		return file;
	}

	select(ci: number) {
		for (const [other, pending] of this.pending) if (other !== ci) {
			pending.controller.abort();
			this.pending.delete(other);
		}
	}

	abort() {
		for (const pending of this.pending.values()) pending.controller.abort();
		this.pending.clear();
		this.hintLifetime.abort();
		this.hintLifetime = new AbortController();
	}

	forgetCommit(ci: number) {
		this.hintLifetime.abort();
		this.hintLifetime = new AbortController();
		this.pending.get(ci)?.controller.abort();
		this.pending.delete(ci);
		this.commits.delete(ci);
		this.stops.forEach((stop, i) => { if (stop.ci === ci) this.hints.delete(i + 1); });
	}

	commit(ci: number): Promise<string> {
		const cached = this.commits.get(ci);
		if (cached !== undefined) return Promise.resolve(cached);
		const active = this.pending.get(ci);
		if (active) return active.promise;
		const commit = ci === 0 ? this.range.all : this.range.commits[ci - 1];
		if (!commit) return Promise.reject(new Error("No such review commit."));
		const controller = new AbortController();
		const pending: Pending = { controller, promise: undefined! };
		pending.promise = (async () => {
			const files: ReviewFileContext[] = [];
			// Bound Git reads as well as serialized evidence for large commits.
			for (const path of [...new Set(commit.hunks.map(h => h.path))].slice(0, 8)) {
				controller.signal.throwIfAborted();
				files.push(await this.file(ci, path, controller.signal));
			}
			controller.signal.throwIfAborted();
			const text = clean(ci === 0
				? await this.generate("branch", reviewBranchContext(this.range, files), controller.signal)
				: await this.generate("commit", reviewCommitContext(this.range, ci, files), controller.signal));
			controller.signal.throwIfAborted();
			this.commits.set(ci, text);
			return text;
		})().finally(() => { if (this.pending.get(ci) === pending) this.pending.delete(ci); });
		this.pending.set(ci, pending);
		return pending.promise;
	}

	async hint(index: number, requested: AbortSignal, refresh = false): Promise<string> {
		const signal = AbortSignal.any([requested, this.hintLifetime.signal]);
		signal.throwIfAborted();
		const stop = this.stops[index - 1];
		if (!stop) throw new Error("No such review hunk.");
		if (!refresh && this.hints.has(index)) return this.hints.get(index)!;
		const explanation = await this.commit(stop.ci);
		signal.throwIfAborted();
		const file = await this.file(stop.ci, stop.path, signal);
		signal.throwIfAborted();
		const text = clean(await this.generate("hunk", reviewHintContext(this.range, index, explanation, file), signal));
		signal.throwIfAborted();
		this.hints.set(index, text);
		return text;
	}
}
