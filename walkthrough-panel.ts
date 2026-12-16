import { basename } from "node:path";
import { getMarkdownTheme, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Key, Markdown, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";

type Position = { index: number; total: number; path: string; line: number };
const key = "pi-ide.walkthrough";

function heading(stop: Position): string {
	return `Stop ${stop.index}/${stop.total} · ${basename(stop.path).replace(/[\x00-\x1f\x7f-\x9f]/g, " ")}:${stop.line}`;
}

function markdown(answer: string): Markdown {
	return new Markdown(answer.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ""), 0, 0, getMarkdownTheme());
}

// A single replaceable view, never another chat message or model request.
export function showPosition(ui: ExtensionUIContext, stop?: Position, answer?: string, preparing = false): void {
	if (!stop) return ui.setWidget(key, undefined);
	ui.setWidget(key, (tui, theme) => {
		const body = answer ? markdown(answer) : undefined;
		return {
			invalidate: () => body?.invalidate(),
			render(width) {
				// An accent rail sets the walkthrough apart from the transcript
				// without any manual border width accounting.
				const rail = theme.fg("accent", "│");
				const content = Math.max(1, width - 2);
				// Give the complete explanation room before falling back to the reader.
				const limit = Math.max(1, tui.terminal.rows - 11);
				const lines = body?.render(content) ?? [];
				const clipped = lines.length + 1 > limit;
				const label = heading(stop) + (body ? " · cached" : preparing ? " · preparing explanation…" : "");
				const result = [`${rail} ${theme.bold(theme.fg("accent", truncateToWidth(label, content)))}`];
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
