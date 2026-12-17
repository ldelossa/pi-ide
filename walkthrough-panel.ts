import { basename } from "node:path";
import { getMarkdownTheme, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Key, Markdown, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

type Position = { kind?: string; index: number; total: number; path: string; line: number };
const key = "pi-ide.walkthrough";
const spinner = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

function heading(stop: Position): string {
	// All changes covers the whole range: "All changes · 3 commits".
	if (stop.kind === "Branch") return `${stop.path.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")} · ${stop.total} commits`;
	const location = stop.kind === "Commit" ? stop.path : `${basename(stop.path)}:${stop.line}`;
	return `${stop.kind ?? "Stop"} ${stop.index}/${stop.total} · ${location.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")}`;
}

function markdown(answer: string): Markdown {
	return new Markdown(answer.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ""), 0, 0, getMarkdownTheme());
}

// A single replaceable view, never another chat message or model request.
export function showPosition(ui: ExtensionUIContext, stop?: Position, answer?: string, preparing = false): void {
	if (!stop) return ui.setWidget(key, undefined);
	ui.setWidget(key, (tui, theme) => {
		const body = answer ? markdown(answer) : undefined;
		const loading = preparing && !body;
		const title = heading(stop);
		const suffix = loading ? " · Generating" : body ? " · cached" : "";
		let frame = 0;
		// Pi disposes the previous widget on replacement, removal or UI reset.
		const timer = loading ? setInterval(() => {
			frame = (frame + 1) % spinner.length;
			tui.requestRender();
		}, 100) : undefined;
		timer?.unref();
		return {
			dispose: () => clearInterval(timer),
			invalidate: () => body?.invalidate(),
			render(width) {
				const rail = theme.fg("accent", loading ? spinner[frame] : "│");
				if (width < 3) return [width > 0 ? rail : ""];
				const content = width - 2;
				// Give the complete explanation room before falling back to the reader.
				const limit = Math.max(1, tui.terminal.rows - 11);
				const lines = body?.render(content) ?? [];
				const clipped = lines.length + 1 > limit;
				const room = content - visibleWidth(suffix);
				const label = room > `${stop.kind ?? "Stop"} ${stop.index}/${stop.total}`.length
					? truncateToWidth(title, room) + suffix : truncateToWidth(title, content);
				const result = [`${rail} ${theme.bold(theme.fg("accent", label))}`];
				if (limit < 2) return result;
				result.push(...lines.slice(0, limit - (clipped ? 2 : 1)).map((line) => `${rail} ${line}`));
				if (clipped) result.push(`${rail} ${theme.fg("muted", truncateToWidth("/ide-answer · full explanation", content))}`);
				return result;
			},
		};
	});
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
