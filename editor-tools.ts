import { randomUUID } from "node:crypto";
import { relative, resolve } from "node:path";
import { SettingsManager, type AgentEndEvent, type ExtensionAPI, type ExtensionContext, type ExtensionUIContext, type MessageStartEvent } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { IdeClient, McpResult } from "./client.ts";
import { showAnswer, showPosition } from "./walkthrough-panel.ts";
import { WalkthroughPrefetch } from "./walkthrough-prefetch.ts";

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
type ActiveStop = Stop & { id: string; title: string; index: number; total: number; noteShown: boolean; peekVisible?: boolean; revision?: number };
type Snapshot = Partial<ActiveStop> & { ended?: boolean; origin?: "editor" | "pi"; change?: "visit" | "visibility" | "end" };
const navigationActions = ["next", "back", "jump", "dismiss", "peek", "end", "status"];

function quotaExceeded(error: unknown): boolean {
	return /\b(?:usage limit (?:has been )?reached|usage_limit_reached|insufficient_quota|exceeded your current quota)\b/i.test(String(error));
}

export function navigationSettings(cwd: string): { auto: boolean; editorNotes: boolean; prefetch: boolean; reviewPrefetch: boolean } {
	const raw = (SettingsManager.create(cwd).getGlobalSettings() as Record<string, unknown>)["pi-ide"];
	const value = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
	// Code reviews prefetch by default; "reviewPrefetch": false generates on visit only.
	// Walkthrough prefetch is on by default (two at a time); 0 or false turns it off.
	return { auto: value.revealFile === "auto", editorNotes: value.walkthroughNotes === "editor",
		prefetch: value.walkthroughPrefetch !== 0 && value.walkthroughPrefetch !== false,
		reviewPrefetch: value.reviewPrefetch !== false };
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

type Explanation = Pick<ActiveStop, "id" | "index"> & {
	// Only automatic editor turns get a cancellable request identity.
	requestId?: string;
	signal?: AbortSignal;
	superseded?: boolean;
	answer?: string;
};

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
	private readonly answers = new Map<number, string>();
	private prefetch?: WalkthroughPrefetch;
	private explaining?: Explanation;
	private panel?: ExtensionUIContext;
	private reader?: AbortController;
	private waiting?: { stop: ActiveStop; explicit: boolean };
	private settleTimer?: ReturnType<typeof setTimeout>;
	private approval?: { id: string; paths: Set<string> };

	private readonly pi: ExtensionAPI;
	private readonly changed: () => void;
	private revision = 0;
	private starting?: string;
	private frame?: { client: IdeClient | null; id?: string; revision: number };
	// The editor connection of the last transition, for display-only progress.
	private client?: IdeClient;
	// Per-stop prefetch failures (message), cleared when the stop is retried.
	private readonly failures = new Map<number, string>();
	private ticker?: { id: string; index: number; started: number; timer: ReturnType<typeof setInterval>; sent: boolean };

	constructor(pi: ExtensionAPI, changed = (): void => {}) {
		this.pi = pi;
		this.changed = changed;
	}

	status(): string | undefined {
		const stop = this.active;
		if (!stop) return;
		const visibility = stop.peekVisible === undefined ? "" : stop.peekVisible ? " · peek open" : " · peek hidden";
		return `Walkthrough ${stop.index}/${stop.total}${visibility} · ${this.answers.size} cached`;
	}

	// A model command must use the position the model saw, not the position
	// at tool execution time. A slash command uses the current live position.
	capture(client: IdeClient | null): void {
		this.frame = { client, id: this.active?.id, revision: this.revision };
	}

	async transition(client: IdeClient, ctx: ExtensionContext, args: Record<string, unknown>, command = false): Promise<string> {
		this.client = client;
		const starting = typeof args.id === "string";
		const tool = starting ? "startWalkthrough" : "navigateWalkthrough";
		const sync = client.supportsInput("startWalkthrough", "expectedRevision") && client.supportsInput("navigateWalkthrough", "expectedRevision");
		const status = args.action === "status";
		const frame = command ? undefined : this.frame;
		const expected = frame?.revision ?? this.revision;
		if (!status && frame && (frame.client !== client || expected !== this.revision || frame.id !== this.active?.id)) {
			throw new Error("The walkthrough changed since the request. Do not retry automatically.");
		}
		if (status && !sync) return "WALKTHROUGH_STATUS";
		if (!starting && !status && !this.active) throw new Error("No active walkthrough.");
		if (!sync && (args.action === "peek" || args.action === "dismiss")) throw new Error("This editor cannot control peek visibility from Pi.");
		if (starting && this.pending) throw new Error("A walkthrough transition is already in progress.");
		if (starting) this.starting = args.id as string;
		const guard = sync && !status ? { expectedRevision: expected, id: starting ? args.id : this.active!.id } : {};
		let reply: McpResult;
		try {
			reply = await this.request(() => client.callTool(tool, { ...args, ...guard }, MAX_EDITOR_TIMEOUT_MS));
		} catch (error) {
			// A timeout is not evidence the editor mutation failed. Read
			// back the committed state once, without ever replaying the action.
			if (sync && !status && client.isConnected() && /timed out/i.test(String(error))) {
				await this.transition(client, ctx, { action: "status" }, true);
				throw new Error(`Walkthrough request timed out. ${this.status() ?? "No active walkthrough."} Do not retry automatically.`);
			}
			if (starting && this.starting === args.id) this.starting = undefined;
			throw error;
		}
		if (!client.isConnected()) throw new Error("The editor connection changed.");
		const marker = expectEditor(reply, "WALKTHROUGH_STARTED", "WALKTHROUGH_MOVED", "WALKTHROUGH_BOUNDARY",
			"WALKTHROUGH_STALE", "WALKTHROUGH_STATUS", "WALKTHROUGH_NO_ROOM");
		// Both the notification and the response carry the same committed
		// snapshot. Applying either first is safe, including after a lost event.
		const snapshot = sync && reply.content[1]?.text ? JSON.parse(reply.content[1].text) as Snapshot : undefined;
		if (snapshot) this.update(snapshot, ctx);
		if (marker === "WALKTHROUGH_STALE" || (snapshot && (snapshot.revision !== this.revision ||
			(snapshot.ended ? !!this.active : snapshot.id !== this.active?.id)))) {
			if (starting && this.starting === args.id) this.starting = undefined;
			throw new Error(`Walkthrough changed. ${this.status() ?? "No active walkthrough."} Do not retry automatically.`);
		}
		if (sync && !status && !snapshot) throw new Error("The editor did not confirm the walkthrough state.");
		return marker;
	}

	async navigate(client: IdeClient, ctx: ExtensionContext, action: string, index?: number, command = false) {
		if (!navigationActions.includes(action)) throw new Error("Use next, prev, jump N, dismiss, peek, status or end.");
		if (action === "jump") {
			if (!Number.isSafeInteger(index) || !index || index < 1) throw new Error("Specify a positive stop index for jump.");
			if (!client.supportsInput("navigateWalkthrough", "index")) throw new Error("This editor only supports next, back and end.");
		} else if (index !== undefined) throw new Error("Only jump takes a stop index.");
		const result = await this.transition(client, ctx, { action, index }, command);
		if (result === "WALKTHROUGH_BOUNDARY") return textResult("No walkthrough stop in that direction.");
		if (result === "WALKTHROUGH_NO_ROOM") return textResult("Not enough room for the peek. The walkthrough is still active.");
		if (action === "end") return textResult("Walkthrough ended.");
		if (command && result === "WALKTHROUGH_MOVED" && ["next", "back", "jump"].includes(action)) {
			const stop = this.active;
			if (stop && this.panel && !this.answers.has(stop.index) && this.prefetch?.prioritize(stop.index)) {
				this.failures.delete(stop.index);
				this.startTicker(stop);
			}
		}
		if (command || action === "status" || action === "peek" || action === "dismiss") {
			return textResult(this.status() ?? "No active walkthrough.");
		}
		return this.arrival();
	}

	startPrefetch(id: string, title: string, stops: Stop[], ctx: ExtensionContext, canRead: () => boolean): void {
		if (!ctx.model || this.active?.id !== id || !this.active.noteShown || !this.panel) return;
		this.stopPrefetch();
		this.prefetch = new WalkthroughPrefetch({
			id, title, stops, ctx, canRead, model: ctx.model, pi: this.pi, answers: this.answers,
			onAnswer: (index, answer) => {
				if (this.active?.id !== id) return;
				this.answers.set(index, answer);
				this.failures.delete(index);
				this.changed();
				if (this.active.index === index && this.panel) {
					this.stopTicker();
					showPosition(this.panel, this.active, answer);
				}
			},
			onFailure: error => {
				if (this.active?.id !== id) return;
				this.stopPrefetch();
				if (quotaExceeded(error)) this.pauseForQuota(ctx);
				else ctx.ui.notify("Walkthrough prefetch stopped. Cached answers remain available. Use :PiWalkExplain to request an explanation.", "warning");
			},
			// Only an exhausted quota stops the queue; other failures skip that stop.
			fatal: quotaExceeded,
			onStopFailure: (index, error) => {
				if (this.active?.id !== id) return;
				this.failures.set(index, error instanceof Error ? error.message : String(error));
				if (this.active.index === index) this.showFailure(index);
			},
		});
		// Queue the visible stop first. The workers start when the tool turn settles.
		this.prefetch.prioritize(this.active.index);
		this.startTicker(this.active);
	}

	// Display-only progress for the current stop in the peek note header.
	private editorProgress(stop: ActiveStop, text: string) {
		const client = this.client;
		if (!client?.isConnected() || !client.supportsInput("navigateWalkthrough", "progress")) return;
		const progress = text.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 120);
		void client.callTool("navigateWalkthrough", { action: "progress", id: stop.id, index: stop.index, progress }, 2000).catch(() => {});
	}

	// "preparing explanation · Ns" while the current stop waits for its
	// explanation; the editor header shows it once the wait passes 1.5 s.
	private startTicker(stop: ActiveStop) {
		this.stopTicker();
		if (!this.panel || this.answers.has(stop.index)) return;
		const started = Date.now();
		const tick = () => {
			const t = this.ticker, active = this.active;
			if (!t || !active || active.id !== t.id || active.index !== t.index || this.answers.has(t.index) || !this.panel) return this.stopTicker(false);
			const detail = `preparing explanation · ${Math.round((Date.now() - started) / 1000)}s`;
			showPosition(this.panel, active, undefined, detail);
			if (Date.now() - started >= 1500) { t.sent = true; this.editorProgress(active, detail); }
		};
		this.ticker = { id: stop.id, index: stop.index, started, timer: setInterval(tick, 1000), sent: false };
		this.ticker.timer.unref?.();
		tick();
	}

	private stopTicker(clear = true) {
		const t = this.ticker;
		if (!t) return;
		this.ticker = undefined;
		clearInterval(t.timer);
		const active = this.active;
		if (clear && t.sent && active && active.id === t.id && active.index === t.index) this.editorProgress(active, "");
	}

	// A failed stop stays visible until the next move; visiting it retries.
	private showFailure(index: number) {
		const active = this.active;
		const reason = this.failures.get(index);
		if (!active || active.index !== index || !reason) return;
		this.stopTicker(false);
		const failed = `failed: ${reason.replace(/\.$/, "")} · move or :PiWalkExplain to retry`;
		if (this.panel) showPosition(this.panel, active, undefined, failed);
		this.editorProgress(active, "explanation failed · move or :PiWalkExplain");
	}

	pausePrefetch(): void {
		this.prefetch?.pause();
	}

	stopPrefetch(): void {
		this.stopTicker();
		if (!this.prefetch) return;
		this.prefetch.close();
		this.prefetch = undefined;
		if (this.active && this.panel) showPosition(this.panel, this.active, this.answers.get(this.active.index));
	}

	disconnect(ctx: ExtensionContext): void {
		this.cancelStale(ctx);
		this.reset();
	}

	reset(revision = 0): void {
		this.revision = revision;
		this.starting = undefined;
		this.stopPrefetch();
		this.cancelExplanation();
		this.explaining = undefined;
		this.answers.clear();
		this.clearPanel();
		this.active = undefined;
		this.approval = undefined;
		this.explanationsPaused = false;
		this.changed();
	}

	private clearPanel(): void {
		this.reader?.abort();
		this.reader = undefined;
		if (this.panel) showPosition(this.panel);
		this.panel = undefined;
	}

	async showCached(ctx: ExtensionContext): Promise<void> {
		const stop = this.active;
		const answer = stop && this.answers.get(stop.index);
		if (!stop || !answer) {
			ctx.ui.notify("No completed explanation for this stop yet.", "info");
			return;
		}
		this.reader?.abort();
		const reader = this.reader = new AbortController();
		try {
			await showAnswer(ctx.ui, stop, answer, reader.signal);
		} finally {
			if (this.reader === reader) this.reader = undefined;
		}
	}

	onUserInput(): void {
		this.cancelExplanation();
		this.clearPanel();
		// A steered response may now be answering a question. Never abort
		// it or save its text as the original stop explanation.
		this.explaining = undefined;
	}

	onMessageStart({ message }: MessageStartEvent, ctx: ExtensionContext): void {
		if (message.role === "user") return this.onUserInput();
		const run = this.explaining;
		if (!run?.requestId || message.role !== "custom" || message.customType !== "pi-ide.walkthrough-explain") return;
		if ((message.details as { requestId?: string } | undefined)?.requestId !== run.requestId) return;
		run.signal = ctx.signal;
		// The cursor may already have moved during before_agent_start.
		this.cancelStale(ctx, this.active);
	}

	private cancelStale(ctx: ExtensionContext, destination?: ActiveStop): void {
		const run = this.explaining;
		if (!run?.signal || run.signal.aborted || run.superseded) return;
		if (run.id === destination?.id && run.index === destination.index) return;
		// abort() targets the whole agent. Verify the exact live run as
		// well as the originating request ID before cancelling anything.
		if (ctx.signal !== run.signal || ctx.isIdle() || ctx.hasPendingMessages()) return;
		run.superseded = true;
		ctx.abort();
	}

	// Keep editor movement out of Pi's steering queue. Only the latest visit
	// can request a turn, and both the dwell time and agent idleness must hold.
	cancelExplanation(): void {
		clearTimeout(this.settleTimer);
		this.settleTimer = undefined;
		this.waiting = undefined;
	}

	private schedule(stop: ActiveStop, ctx: ExtensionContext, explicit: boolean): void {
		this.cancelExplanation();
		if (this.explanationsPaused || (!explicit && this.answers.has(stop.index))) return;
		if (this.explaining?.id === stop.id && this.explaining.index === stop.index && !this.explaining.superseded) return;
		this.waiting = { stop, explicit };
		if (explicit) {
			this.flushExplanation(ctx);
		} else {
			this.settleTimer = setTimeout(() => {
				this.settleTimer = undefined;
				this.flushExplanation(ctx);
			}, 750);
		}
	}

	// An editor can request another explanation, not supply a prompt or location.
	explain(params: unknown, ctx: ExtensionContext): void {
		const request = params as { id?: unknown; index?: unknown; revision?: number } | null;
		if (!this.active || request?.id !== this.active.id || request.index !== this.active.index) return;
		if (request.revision !== undefined && request.revision !== this.revision) return;
		if (this.explanationsPaused && ctx.hasUI) {
			ctx.ui.notify("Usage limit reached. Send a successful prompt in Pi before requesting another explanation.", "warning");
		}
		this.schedule(this.active, ctx, true);
	}

	private flushExplanation(ctx: ExtensionContext): void {
		if (!this.waiting || this.settleTimer || !ctx.isIdle() || ctx.hasPendingMessages()) return;
		const { stop, explicit } = this.waiting;
		this.waiting = undefined;
		if (stop !== this.active || (!explicit && this.answers.has(stop.index))) return;
		if (!explicit && stop.noteShown && this.prefetch?.id === stop.id && this.prefetch.prioritize(stop.index)) {
			this.failures.delete(stop.index);
			return;
		}
		this.pausePrefetch();
		const requestId = explicit ? undefined : randomUUID();
		this.explaining = { id: stop.id, index: stop.index, requestId };
		if (explicit) this.clearPanel();
		this.pi.sendMessage({
			customType: "pi-ide.walkthrough-explain", display: false,
			details: { walkthroughId: stop.id, index: stop.index, requestId },
			content: `Explain stop ${stop.index}/${stop.total} at ${JSON.stringify(target(stop))}: what the code does and why it matters here. Stay on this target even if the editor moves. Then wait for the user. Do not advance.`,
		}, { triggerTurn: true });
	}

	onAgentSettled(aborted: boolean, ctx: ExtensionContext): void {
		const run = this.explaining;
		this.explaining = undefined;
		if (!aborted && run?.answer && !run.superseded && run.id === this.active?.id) {
			this.answers.set(run.index, run.answer);
			this.changed();
		}
		// Escape cancels pending work too. Our own cancellation must preserve
		// the timer (or the already settled destination) for the new visit.
		if (aborted && !run?.superseded) {
			this.cancelExplanation();
			this.stopPrefetch();
			return;
		}
		this.flushExplanation(ctx);
		if (!this.explaining && ctx.isIdle() && !ctx.hasPendingMessages()) this.prefetch?.resume();
	}

	// Use the completed run, not individual streaming updates or rendered error text.
	// Only a successful user turn proves that the user can get an answer again.
	onAgentEnd({ messages }: AgentEndEvent, ctx: ExtensionContext): void {
		if (!this.active) return;
		const reply = messages.findLast((m) => m.role === "assistant");
		if (reply?.role !== "assistant") return;
		const userTurn = messages.some((m) => m.role === "user");
		const run = this.explaining;
		if (run) {
			run.signal = undefined;
			run.answer = reply.stopReason === "stop" && !run.superseded
				? reply.content.filter(block => block.type === "text").map(block => block.text).join("\n\n").trim()
				: undefined;
		}
		if (this.explanationsPaused) {
			if (userTurn && reply.stopReason === "stop") this.explanationsPaused = false;
			return;
		}
		if (reply.stopReason !== "error" || !quotaExceeded(reply.errorMessage)) return;
		const explanation = messages.findLast((m) => m.role === "custom" && m.customType === "pi-ide.walkthrough-explain");
		if (explanation?.role === "custom") {
			if ((explanation.details as { walkthroughId?: string } | undefined)?.walkthroughId !== this.active.id) return;
		} else if (!userTurn) return;
		this.pauseForQuota(ctx);
	}

	private pauseForQuota(ctx: ExtensionContext): void {
		this.stopPrefetch();
		this.cancelExplanation();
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

	// Even legacy editor events must belong to a tour initiated by Pi.
	onNotification(params: unknown, ctx: ExtensionContext): void {
		const id = (params as Snapshot | null)?.id;
		if (!id || (id !== this.starting && id !== this.active?.id)) return;
		this.update(params, ctx);
	}

	update(params: unknown, ctx: ExtensionContext): void {
		if (!params || typeof params !== "object") return;
		const value = params as Snapshot;
		if (typeof value.id !== "string") return;
		if (value.revision !== undefined) {
			if (!Number.isSafeInteger(value.revision) || value.revision <= this.revision) return;
			if (value.id !== this.active?.id && value.id !== this.starting) return;
		} else if (this.revision) return;
		if (value.ended) {
			if (this.active?.id === value.id || (value.revision && this.starting === value.id)) {
				this.cancelStale(ctx);
				this.reset(value.revision);
			} else if (this.approval?.id === value.id) this.approval = undefined;
			return;
		}
		if (typeof value.title !== "string" || typeof value.path !== "string" || typeof value.note !== "string" ||
			typeof value.index !== "number" || typeof value.total !== "number" || typeof value.line !== "number") return;
		if (value.revision) this.revision = value.revision;
		if (this.starting === value.id) this.starting = undefined;
		if (value.change === "visibility" && this.active?.id === value.id && this.active.index === value.index) {
			this.active.peekVisible = value.peekVisible;
			this.active.revision = value.revision;
			if (!value.peekVisible) this.clearPanel();
			else if (ctx.hasUI) {
				this.panel = ctx.ui;
				showPosition(ctx.ui, this.active, this.answers.get(value.index), !!this.prefetch && !this.explaining);
			}
			this.changed();
			return;
		}
		this.reader?.abort();
		if (this.active?.id !== value.id) {
			this.stopPrefetch();
			this.answers.clear();
			this.explanationsPaused = false;
			if (this.approval?.id !== value.id) this.approval = undefined;
		}
		// Visibility updates mutate the current view, never the logged arrival or the RPC snapshot.
		const stop = this.active = { ...value } as ActiveStop;
		this.changed();
		this.cancelStale(ctx, stop);
		this.prefetch?.prioritize(undefined);
		// Session-only entries preserve every visit without filling chat or
		// feeding intermediate notes to a model that is still working.
		if (stop.noteShown) {
			this.pi.appendEntry("pi-ide.walkthrough-note", stop);
		} else {
			this.pi.sendMessage({
				customType: "pi-ide.walkthrough-note", display: true,
				content: `${stop.title} (${stop.index}/${stop.total}) · ${target(stop)}\n${stop.note}`,
				details: { editorNoteShown: false },
			}, { triggerTurn: false });
		}
		// Notifications may arrive after a tool reply or during a different RPC.
		const editor = value.origin === "editor" || (value.origin === undefined && this.pending === 0);
		const cached = this.answers.get(stop.index);
		if (ctx.hasUI && (stop.noteShown || cached)) {
			this.panel = ctx.ui;
			// Show the wait immediately, but keep priority changes debounced.
			// Arriving at a failed stop retries it, so it shows the wait again.
			this.stopTicker(false);
			if (!cached && editor && this.prefetch) this.startTicker(stop);
			else showPosition(ctx.ui, stop, cached, editor && !!this.prefetch);
		} else {
			this.clearPanel();
		}
		if (editor) {
			this.schedule(stop, ctx, false);
		} else {
			this.cancelExplanation();
		}
	}

	arrival(first?: { id: string; stop: Stop; total: number }) {
		// The first notification may arrive before or after the start acknowledgement.
		const stop = this.active;
		let heading = stop ? `Stop ${stop.index}/${stop.total} · ${target(stop)}` : "Walkthrough stop reached";
		// The panel owns the first explanation. Mixed tool batches can still
		// get a follow-up, so identify the panel in the result as well.
		if (first && this.prefetch?.id === first.id && this.panel) {
			return { ...textResult(`${heading}\nThe explanation card for this stop is being prepared.`), terminate: true };
		}
		if (!first && stop && this.prefetch && this.panel && this.answers.has(stop.index)) {
			return textResult(`${heading}\nThe full cached explanation is displayed in Pi. Acknowledge the move briefly without repeating it, then wait.`);
		}
		this.explaining = first ? { id: first.id, index: 1 } : stop && { id: stop.id, index: stop.index };
		// An editor jump can beat the tool acknowledgement. Do not explain
		// the same destination again when this Pi response finishes.
		if (this.waiting && this.waiting.stop.id === this.explaining?.id && this.waiting.stop.index === this.explaining.index) {
			this.cancelExplanation();
		}
		if (first && (stop?.id !== first.id || stop.index !== 1)) {
			heading = `Stop 1/${first.total} · ${target(first.stop)}\n${first.stop.note}`;
		}
		return textResult(`${heading}\nExplain this stop now: what the code does and why it matters here. Then wait for the user. Do not advance.`);
	}

	context(): string | null {
		if (!this.active) return null;
		const previousExplanation = this.explaining ? undefined : this.answers.get(this.active.index);
		return `<ide_walkthrough>\nUse navigate_walkthrough only for user-requested movement, peek visibility, status or ending the tour. Unrelated questions are not walkthrough requests. Jump by index only on explicit request. Never silently skip an unreachable stop. It reveals the stop itself. Do not call reveal_file to advance or repeat it. Questions do not move the tour.\nStops may be reached out of order when the user jumps in the editor. Do not treat an unvisited earlier stop as a mistake. This is live position data, not a request to explain a new stop or change the subject. A previousExplanation is on the user's screen as the latest card in the chat (collapsed it shows the stop note; expanded, the explanation): build on it, do not restate it, and answer the actual question.\n${JSON.stringify({ ...this.active, previousExplanation }).replaceAll("<", "\\u003c")}\n</ide_walkthrough>`;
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
		promptGuidelines: ["Call start_walkthrough on its own. If an explanation card is being prepared, do not repeat it in chat or advance. If the tool asks you to explain stop 1, explain the code in the same response, not just the tour overview or navigation instructions."],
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
			const model = ctx.model;
			const prefetch = preferences.prefetch && preferences.editorNotes && ctx.hasUI
				&& model && typeof ctx.modelRegistry?.streamSimple === "function";
			const readApproved = prefetch && pi.getActiveTools().includes("read");
			const disclosure = prefetch
				? `\nPrepare panel explanations for ${stops.length} stop${stops.length === 1 ? "" : "s"} with ${model.provider}/${model.id} (up to two at a time, including unvisited stops)? Background model requests use quota. Cancelled work may restart. The model receives the title and nearby notes.`
					+ (readApproved ? " Include up to 25 lines of saved source near each stop in this workspace." : "")
				: "";
			const body = `Allow reveals anywhere in these files while this walkthrough is active?${disclosure}\n\n${preview}`;
			if (!await permitted(ctx, preferences.auto && !prefetch, `Start walkthrough: ${title}?`, body, signal)) {
				return textResult("Walkthrough declined. Do not retry unless the user asks.");
			}
			if (currentClient() !== client) throw new Error("The editor connection changed before the walkthrough.");
			const id = randomUUID();
			await walkthrough.transition(client, ctx, { id, title, stops, show_notes: preferences.editorNotes });
			if (currentClient() !== client) throw new Error("The editor connection changed.");
			if (!preferences.auto && currentClient() === client) walkthrough.approve(id, stops);
			if (prefetch && currentClient() === client && ctx.model?.id === model.id && ctx.model.provider === model.provider) {
				walkthrough.startPrefetch(id, title, stops, ctx, () => Boolean(readApproved && currentClient() === client && pi.getActiveTools().includes("read")));
			}
			return walkthrough.arrival({ id, stop: stops[0], total: stops.length });
		},
	});
	pi.registerTool({
		name: "navigate_walkthrough", label: "navigate walkthrough",
		description: "On user request: next, back, jump to a numbered stop, dismiss or reopen (peek) the overlay, check status, or end the tour. Dismiss does not end. Do not retry stale moves or skip invalid stops.",
		parameters: objectSchema({
			action: { type: "string", enum: navigationActions },
			index: { ...positive, description: "1-based stop number. Required only for jump." },
		}, ["action"]),
		async execute(_id, params, signal, _update, ctx) {
			const client = requireTool(currentClient, "navigateWalkthrough");
			const { action, index } = params as { action: string; index?: number };
			signal?.throwIfAborted();
			return walkthrough.navigate(client, ctx, action, index);
		},
	});
}
