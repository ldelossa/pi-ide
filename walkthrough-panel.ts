import { basename } from "node:path";
import { getMarkdownTheme, type ExtensionAPI, type ExtensionUIContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Box, Key, Markdown, matchesKey, Spacer, Text, truncateToWidth, type Component } from "@earendil-works/pi-tui";

type Position = { kind?: string; index: number; total: number; path: string; line: number; note?: string };

function heading(stop: Position): string {
	// All changes covers the whole range: "All changes · 3 commits".
	if (stop.kind === "Branch") return `${stop.path.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")} · ${stop.total} commits`;
	const location = stop.kind === "Commit" ? stop.path : `${basename(stop.path)}:${stop.line}`;
	return `${stop.kind ?? "Stop"} ${stop.index}/${stop.total} · ${location.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")}`;
}

function markdown(answer: string): Markdown {
	return new Markdown(answer.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ""), 0, 0, getMarkdownTheme());
}

// Explanation cards in the conversation. Arriving at a review hunk or
// walkthrough stop whose content is ready places a collapsed card (the same
// short note the editor shows, Ctrl+O for the full explanation). Cards are
// display-only entries; the model reads the latest card through hidden context.
export const CARD = "pi-ide.card";
type CardData = { title: string; summary?: string; prose?: string; serial?: string };
const DWELL_MS = 800;
// Unique per process, so a card restored from an earlier session is never "latest".
const process_run = `${process.pid}-${Date.now().toString(36)}`;
let serial = 0;
let cards: { pi: ExtensionAPI } | undefined;
let latest: (CardData & { key: string }) | undefined;
let pending: { key: string; timer: ReturnType<typeof setTimeout>; run: () => void } | undefined;
// Serial of the latest card whose expansion the editor flipped, and the last
// footer status (rewritten to make Pi redraw the chat).
let flipped: string | undefined;
let lastStatus: string | undefined;

// The collapsed card's preview: the first block with actual text. Markdown
// headings and rules are skipped, since prose often opens with "## Purpose".
function firstParagraph(text: string) {
	let paragraph = "";
	for (const block of text.trim().split(/\n\s*\n/)) {
		paragraph = block.split("\n").filter(line => !/^\s{0,3}(#{1,6}(\s|$)|([-*_]\s*){3,}$)/.test(line)).join("\n").trim();
		if (paragraph) break;
	}
	return paragraph.length > 400 ? paragraph.slice(0, 400).replace(/\s+\S*$/, "") + "…" : paragraph;
}

// Ctrl+O is global in Pi. A card decides at draw time whether it is still the
// latest one, so only the newest card expands; older cards stay at their note.
class CardView implements Component {
	private readonly data: CardData;
	private readonly expanded: boolean;
	private readonly theme: Theme;
	constructor(data: CardData, expanded: boolean, theme: Theme) { this.data = data; this.expanded = expanded; this.theme = theme; }
	invalidate() {}
	render(width: number): readonly string[] {
		const { data, theme } = this;
		const current = data.serial !== undefined && data.serial === latest?.serial;
		const box = new Box(1, 0, (text: string) => theme.bg("customMessageBg", text));
		box.addChild(new Text(theme.bold(theme.fg(current ? "accent" : "muted", data.title.replace(/[\x00-\x1f\x7f-\x9f]/g, " "))), 0, 0));
		const summary = data.summary ?? (data.prose ? firstParagraph(data.prose) : "");
		if (summary) box.addChild(markdown(summary));
		// Neovim's explanation key flips the latest card without Pi's global Ctrl+O.
		const open = this.expanded !== (current && flipped === data.serial);
		if (data.prose && current && open) {
			// Text("") renders no rows; a Spacer keeps the note and explanation apart.
			box.addChild(new Spacer(1));
			box.addChild(markdown(data.prose));
		} else if (data.prose && current) box.addChild(new Text(theme.fg("muted", "Ctrl+O for more"), 0, 0));
		return box.render(width);
	}
}

// Expand or collapse the latest card, like Ctrl+O but only for that card.
// Returns false when there is no card with a longer explanation yet.
export function toggleLatestCard(ui: ExtensionUIContext): boolean {
	if (!latest?.prose || !latest.serial) return false;
	flipped = flipped === latest.serial ? undefined : latest.serial;
	// Entries draw at render time; a status change makes Pi render again.
	const status = lastStatus ?? latest.title;
	ui.setStatus("pi-ide.position", status + " ");
	ui.setStatus("pi-ide.position", status);
	return true;
}

export function enableCards(pi: ExtensionAPI) {
	cards = { pi };
	pi.registerEntryRenderer(CARD, (entry, { expanded }, theme) =>
		new CardView((entry as { data?: CardData }).data ?? { title: "" }, expanded, theme));
}

export function latestCard(): CardData | undefined { return latest && { title: latest.title, summary: latest.summary, prose: latest.prose }; }

// A question asked before the dwell elapses still gets its card above it.
export function flushCard() {
	const job = pending;
	if (!job) return;
	clearTimeout(job.timer);
	job.run();
}

function place(ui: ExtensionUIContext, key: string, data: CardData) {
	if (latest?.key === key) return;
	if (pending?.key === key) return;
	clearTimeout(pending?.timer);
	// Skimming past an item places nothing; staying briefly places its card.
	const run = () => {
		if (pending?.key !== key) return;
		pending = undefined;
		const card = { ...data, serial: `${process_run}-${++serial}` };
		latest = { key, ...card };
		cards?.pi.appendEntry(CARD, card);
		lastStatus = data.title;
		ui.setStatus("pi-ide.position", data.title);
	};
	const timer = setTimeout(run, DWELL_MS);
	timer.unref?.();
	pending = { key, timer, run };
}

// The footer shows the position and whether its content is still pending.
function cardPosition(ui: ExtensionUIContext, stop?: Position, answer?: string, preparing: boolean | string = false, summary?: string) {
	if (!stop) {
		clearTimeout(pending?.timer);
		pending = undefined;
		latest = undefined;
		lastStatus = undefined;
		ui.setStatus("pi-ide.position", undefined);
		return;
	}
	const title = heading(stop);
	summary ??= stop.note;
	const ready = summary !== undefined ? answer !== undefined || !preparing : answer !== undefined;
	// A string says what is happening (or what failed) instead of "preparing".
	const detail = typeof preparing === "string" ? preparing : preparing ? "preparing" : "no explanation";
	lastStatus = ready ? title : `${title} · ${detail}`;
	ui.setStatus("pi-ide.position", lastStatus);
	if (!ready) {
		if (pending && pending.key !== title) { clearTimeout(pending.timer); pending = undefined; }
		return;
	}
	place(ui, `${title}\u0000${summary ?? ""}\u0000${answer ?? ""}`, { title, summary, prose: answer });
}

// The position view: explanation cards in the chat plus a footer status line.
// Never another model request or a chat message the model reads.
export function showPosition(ui: ExtensionUIContext, stop?: Position, answer?: string, preparing: boolean | string = false, summary?: string): void {
	cardPosition(ui, stop, answer, preparing, summary);
}

export async function showAnswer(ui: ExtensionUIContext, stop: Position, answer: string, signal: AbortSignal): Promise<void> {
	await ui.custom<void>((tui, theme, _keys, done) => {
		const body = markdown(answer);
		let offset = 0;
		const close = () => done();
		signal.addEventListener("abort", close, { once: true });
		return {
			dispose: () => signal.removeEventListener("abort", close),
			invalidate: () => body.invalidate(),
			render(width) {
				const rows = Math.max(1, tui.terminal.rows - 5);
				const lines = body.render(Math.max(width, 1));
				offset = Math.max(0, Math.min(offset, lines.length - rows));
				return [theme.fg("accent", truncateToWidth(heading(stop), width)),
					...lines.slice(offset, offset + rows), theme.fg("muted", truncateToWidth("j/k scroll · q close", width))];
			},
			handleInput(input) {
				if (matchesKey(input, Key.escape) || input === "q" || matchesKey(input, Key.enter)) return done();
				if (input === "j" || matchesKey(input, Key.down)) offset++;
				if (input === "k" || matchesKey(input, Key.up)) offset--;
				tui.requestRender();
			},
		};
	}, { overlay: true, overlayOptions: { width: "90%" } });
}
