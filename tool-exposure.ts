import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { IdeClient } from "./client.ts";
import { lspToolRequirements } from "./lsp-tools.ts";

// Registration stays stable. Only hide optional tools owned by this extension,
// never edit/write, draft recovery, or another extension's similarly named tool.
export function createToolExposure(pi: Pick<ExtensionAPI, "getActiveTools" | "setActiveTools">) {
	const hidden = new Set<string>();
	return (client: IdeClient | null) => {
		const active = new Set(pi.getActiveTools());
		let changed = false;
		function expose(name: string, available: boolean) {
			if (!available && active.delete(name)) {
				hidden.add(name);
				changed = true;
			} else if (available && hidden.delete(name) && !active.has(name)) {
				// Restore only what we hid, not every registered tool. Pi's
				// allowlist or another extension may have excluded the rest.
				active.add(name);
				changed = true;
			}
		}
		const supports = (name: string) => Boolean(client?.isConnected() && client.supportsTool(name));
		expose("reveal_file", supports("revealFile"));
		expose("read_editor_buffer", supports("readEditorBuffer"));
		const walkthrough = supports("startWalkthrough") && supports("navigateWalkthrough");
		expose("start_walkthrough", walkthrough);
		expose("navigate_walkthrough", walkthrough);
		const lsp = supports("lspRequest");
		for (const { name, needsReview } of lspToolRequirements) {
			expose(name, lsp && (!needsReview || Boolean(client?.supportsReviews)));
		}
		if (changed) pi.setActiveTools([...active]);
	};
}
