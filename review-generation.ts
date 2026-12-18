import type { ReviewRange } from "./review-range.ts";
import { reviewBranchContext, reviewCommitContext, reviewHintContext } from "./review-explanation.ts";
import { reviewFileContext, type ReviewFileContext } from "./review-files.ts";

// branch: the All changes explanation, the combined scope's counterpart of commit prose.
export type ReviewGenerationKind = "commit" | "branch" | "hunk";
type Generate = (kind: ReviewGenerationKind, context: string, signal: AbortSignal) => Promise<string>;
type LoadFile = (ci: number, path: string, signal: AbortSignal) => Promise<ReviewFileContext>;
// ticket.foreground is mutable: a background job is promoted when the user
// arrives and starts waiting for it.
// reserved: a foreground job that will need a slot soon (for example a hint
// waiting for its commit explanation); background work leaves room for it.
type Ticket = { foreground: boolean; reserved?: boolean };
type Pending = { controller: AbortController; promise: Promise<string>; ticket: Ticket };
type Waiter = { ticket: Ticket; seq: number; resolve: () => void };

const NEVER = new AbortController().signal;
// Hints of the focused commit prefetched before other commits' explanations.
const LEAD = 2;

// Resolves with `promise`, or rejects when this caller stops waiting. The
// shared work itself keeps running for other waiters (or the cache).
function wait<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal === NEVER) return promise;
	signal.throwIfAborted();
	return new Promise<T>((resolve, reject) => {
		const stop = () => reject(signal.reason);
		signal.addEventListener("abort", stop, { once: true });
		promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
	});
}

function clean(raw: string): string {
	const text = raw.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").trim();
	if (!text || Buffer.byteLength(text) > 32768) throw new Error("Empty or oversized review response.");
	return text;
}

// Commit narrative and hunk hint are different outputs, not differently sized
// views of one answer. This owner keeps their caches and cancellation separate.
//
// Prefetch: with startPrefetch(), every commit explanation and then every
// commit hunk's hint is generated in the background, hints nearest to the
// focused stop first. At most `slots` model calls run at once; whatever the
// user is waiting for (foreground) takes the next free slot ahead of the
// queue. Navigation never cancels prefetched work, and a failed background
// item is not retried until it is visited.
export class ReviewGeneration {
	private readonly commits = new Map<number, string>();
	private readonly hints = new Map<number, string>();
	private readonly pending = new Map<number, Pending>();
	private readonly pendingHints = new Map<number, Pending>();
	private readonly failed = new Set<string>();
	private readonly files = new Map<string, ReviewFileContext>();
	private hintLifetime = new AbortController();
	private readonly stops: { ci: number; path: string }[];
	private readonly loadFile: LoadFile;
	private readonly range: ReviewRange;
	private readonly generate: Generate;
	private readonly slots: number;
	private running = 0;
	private reserved = 0;
	private sequence = 0;
	private waiters: Waiter[] = [];
	private prefetching = false;
	private workers = 0;
	private focused = 1;
	private window = Infinity;

	constructor(range: ReviewRange, generate: Generate, loadFile?: LoadFile, slots = 2) {
		this.range = range;
		this.generate = generate;
		this.slots = Math.max(1, slots);
		// Same order as Neovim: per-commit hunks, then All changes (ci 0).
		this.stops = [...range.commits.flatMap((c, ci) => c.hunks.map(h => ({ ci: ci + 1, path: h.path }))),
			...(range.all?.hunks ?? []).map(h => ({ ci: 0, path: h.path }))];
		this.loadFile = loadFile ?? ((ci, path, signal) =>
			reviewFileContext(range.root, ci === 0 ? range.all! : range.commits[ci - 1], path, signal));
	}

	commitCached(ci: number) { return this.commits.get(ci); }
	hintCached(index: number) { return this.hints.get(index); }
	get prefetchActive() { return this.prefetching; }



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

	private reserve(ticket: Ticket) {
		if (ticket.reserved) return;
		ticket.reserved = true;
		this.reserved++;
	}

	private unreserve(ticket: Ticket) {
		if (!ticket.reserved) return;
		ticket.reserved = false;
		this.reserved--;
		this.release(0);
	}

	// Background work may not use slots reserved for what the user waits for.
	private free(ticket: Ticket) {
		return ticket.foreground ? this.running < this.slots : this.running + this.reserved < this.slots;
	}

	private promote(ticket: Ticket) {
		ticket.foreground = true;
		this.reserve(ticket);
	}

	// Model-call slots: foreground waiters first, then in arrival order.
	private async acquire(ticket: Ticket, signal: AbortSignal) {
		signal.throwIfAborted();
		if (this.free(ticket) && !this.waiters.some(w => w.ticket.foreground || !ticket.foreground)) {
			this.running++;
			this.unreserve(ticket);
			return;
		}
		await new Promise<void>((resolve, reject) => {
			const waiter: Waiter = { ticket, seq: ++this.sequence, resolve };
			const stop = () => {
				this.waiters = this.waiters.filter(w => w !== waiter);
				reject(signal.reason);
			};
			waiter.resolve = () => { signal.removeEventListener("abort", stop); resolve(); };
			signal.addEventListener("abort", stop, { once: true });
			this.waiters.push(waiter);
		});
	}

	private release(finished = 1) {
		this.running -= finished;
		for (;;) {
			const ready = this.waiters.filter(w => this.free(w.ticket));
			if (!ready.length) return;
			const next = ready.reduce((best, w) =>
				w.ticket.foreground !== best.ticket.foreground ? (w.ticket.foreground ? w : best) : (w.seq < best.seq ? w : best));
			this.waiters = this.waiters.filter(w => w !== next);
			this.running++;
			if (next.ticket.reserved) { next.ticket.reserved = false; this.reserved--; }
			next.resolve();
		}
	}

	private async call(ticket: Ticket, kind: ReviewGenerationKind, context: string, signal: AbortSignal) {
		await this.acquire(ticket, signal);
		try { return clean(await this.generate(kind, context, signal)); } finally { this.release(); }
	}

	select(ci: number) {
		// With prefetch, other commits' explanations are wanted anyway.
		if (this.prefetching) return;
		for (const [other, pending] of this.pending) if (other !== ci) {
			pending.controller.abort();
			this.pending.delete(other);
		}
	}

	abort() {
		this.prefetching = false;
		for (const pending of this.pending.values()) pending.controller.abort();
		this.pending.clear();
		this.hintLifetime.abort();
		this.hintLifetime = new AbortController();
		this.pendingHints.clear();
		this.failed.clear();
	}

	forgetCommit(ci: number) {
		this.hintLifetime.abort();
		this.hintLifetime = new AbortController();
		this.pendingHints.clear();
		this.pending.get(ci)?.controller.abort();
		this.pending.delete(ci);
		this.commits.delete(ci);
		this.failed.delete(`c:${ci}`);
		this.stops.forEach((stop, i) => { if (stop.ci === ci) { this.hints.delete(i + 1); this.failed.delete(`h:${i + 1}`); } });
		this.kick();
	}

	// window: for large ranges, only the hints of this many commit hunks
	// nearest the focus are prefetched; the window moves with the user.
	startPrefetch(focus?: number, window?: number) {
		this.prefetching = true;
		if (focus) this.focused = focus;
		if (window !== undefined) this.window = window;
		this.kick();
	}

	stopPrefetch() { this.prefetching = false; }

	// The user now waits only for commit `ci` and, on a hunk, hint `index`.
	// Jobs started for positions they left keep running (prefetch wants them)
	// but lose their priority and reserved slots. Hints nearest the focused
	// stop are prefetched first.
	focus(ci: number, index?: number) {
		const order = index ?? this.stops.findIndex(stop => stop.ci === ci) + 1;
		if (order > 0) this.focused = order;
		for (const [other, job] of this.pendingHints) if (other !== index) this.demote(job.ticket);
		for (const [other, job] of this.pending) if (other !== ci) this.demote(job.ticket);
		this.kick();
	}

	private demote(ticket: Ticket) {
		if (!ticket.foreground) return;
		ticket.foreground = false;
		this.unreserve(ticket);
	}

	commit(ci: number, foreground = true): Promise<string> {
		const cached = this.commits.get(ci);
		if (cached !== undefined) return Promise.resolve(cached);
		const active = this.pending.get(ci);
		if (active) {
			if (foreground) this.promote(active.ticket);
			return active.promise;
		}
		const commit = ci === 0 ? this.range.all : this.range.commits[ci - 1];
		if (!commit) return Promise.reject(new Error("No such review commit."));
		if (foreground) this.failed.delete(`c:${ci}`);
		const controller = new AbortController();
		const pending: Pending = { controller, promise: undefined!, ticket: { foreground } };
		if (foreground) this.reserve(pending.ticket);
		pending.promise = (async () => {
			const files: ReviewFileContext[] = [];
			// Bound Git reads as well as serialized evidence for large commits.
			for (const path of [...new Set(commit.hunks.map(h => h.path))].slice(0, 8)) {
				controller.signal.throwIfAborted();
				files.push(await this.file(ci, path, controller.signal));
			}
			controller.signal.throwIfAborted();
			const text = ci === 0
				? await this.call(pending.ticket, "branch", reviewBranchContext(this.range, files), controller.signal)
				: await this.call(pending.ticket, "commit", reviewCommitContext(this.range, ci, files), controller.signal);
			controller.signal.throwIfAborted();
			this.commits.set(ci, text);
			return text;
		})().catch(error => {
			if (!controller.signal.aborted && !pending.ticket.foreground) this.failed.add(`c:${ci}`);
			throw error;
		}).finally(() => {
			this.unreserve(pending.ticket);
			if (this.pending.get(ci) === pending) this.pending.delete(ci);
			this.kick();
		});
		this.pending.set(ci, pending);
		return pending.promise;
	}

	// The caller's signal only ends its own wait while prefetching; without
	// prefetch, a hint nobody waits for any more is cancelled as before.
	hint(index: number, requested: AbortSignal, refresh = false, foreground = true): Promise<string> {
		if (requested.aborted) return Promise.reject(requested.reason);
		const stop = this.stops[index - 1];
		if (!stop) return Promise.reject(new Error("No such review hunk."));
		if (!refresh && this.hints.has(index)) return Promise.resolve(this.hints.get(index)!);
		let job = refresh ? undefined : this.pendingHints.get(index);
		if (job && foreground) {
			this.promote(job.ticket);
			const commit = this.pending.get(stop.ci);
			if (commit) this.promote(commit.ticket);
		}
		if (!job) job = this.startHint(index, stop, foreground, this.prefetching ? undefined : requested);
		return wait(job.promise, requested);
	}

	private startHint(index: number, stop: { ci: number; path: string }, foreground: boolean, linked?: AbortSignal) {
		if (foreground) this.failed.delete(`h:${index}`);
		const controller = new AbortController();
		const signal = AbortSignal.any([controller.signal, this.hintLifetime.signal, ...(linked ? [linked] : [])]);
		const job: Pending = { controller, promise: undefined!, ticket: { foreground } };
		if (foreground) this.reserve(job.ticket);
		job.promise = (async () => {
			const explanation = await wait(this.commit(stop.ci, job.ticket.foreground), signal);
			signal.throwIfAborted();
			const file = await this.file(stop.ci, stop.path, signal);
			signal.throwIfAborted();
			const text = await this.call(job.ticket, "hunk", reviewHintContext(this.range, index, explanation, file), signal);
			signal.throwIfAborted();
			this.hints.set(index, text);
			return text;
		})().catch(error => {
			if (!signal.aborted && !job.ticket.foreground) this.failed.add(`h:${index}`);
			throw error;
		}).finally(() => {
			this.unreserve(job.ticket);
			if (this.pendingHints.get(index) === job) this.pendingHints.delete(index);
			this.kick();
		});
		this.pendingHints.set(index, job);
		return job;
	}

	// The next background item, in order:
	// 1. the focused commit's explanation,
	// 2. hints for the LEAD nearest hunks of that commit (where the user is
	//    about to look, for example the first hunk from an overview),
	// 3. the other commit explanations, first to last,
	// 4. the remaining commit hunk hints, nearest to the focus first
	//    (within the window, for large ranges).
	// A hint is only picked once its commit explanation is ready.
	private next(): (() => Promise<unknown>) | undefined {
		const open = (ci: number) => ci > 0 && !this.commits.has(ci) && !this.pending.has(ci) && !this.failed.has(`c:${ci}`);
		const focusedCommit = this.stops[this.focused - 1]?.ci ?? 0;
		const nearest = this.stops.map((stop, i) => ({ stop, index: i + 1 })).filter(({ stop }) => stop.ci > 0)
			.sort((a, b) => Math.abs(a.index - this.focused) - Math.abs(b.index - this.focused) || a.index - b.index);
		const wanted = ({ stop, index }: { stop: { ci: number }; index: number }) => !this.hints.has(index) && !this.pendingHints.has(index)
			&& !this.failed.has(`h:${index}`) && this.commits.has(stop.ci);
		const hint = (index: number) => () => this.hint(index, NEVER, false, false);
		if (open(focusedCommit)) return () => this.commit(focusedCommit, false);
		const lead = nearest.filter(({ stop }) => stop.ci === focusedCommit).slice(0, LEAD).find(wanted);
		if (lead) return hint(lead.index);
		for (let ci = 1; ci <= this.range.commits.length; ci++) if (open(ci)) return () => this.commit(ci, false);
		const rest = nearest.slice(0, this.window).find(wanted);
		return rest && hint(rest.index);
	}

	private kick() {
		while (this.prefetching && this.workers < this.slots) {
			const task = this.next();
			if (!task) return;
			this.workers++;
			task().catch(() => {}).finally(() => { this.workers--; this.kick(); });
		}
	}
}
