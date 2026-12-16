import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { IdeClient } from "./client.ts";
import { lspToolRequirements } from "./lsp-tools.ts";

// Use the same capability checks for tool visibility and model context.
function available(client: IdeClient | null) {
	const supports = (name: string) => Boolean(client?.isConnected() && client.supportsTool(name));
	const walkthrough = supports("startWalkthrough") && supports("navigateWalkthrough");
	const lsp = supports("lspRequest");
	return new Map<string, boolean>([
		["start_code_review", supports("codeReview")],
		["navigate_code_review", supports("codeReview")],
		["reveal_file", supports("revealFile")],
		["read_editor_buffer", supports("readEditorBuffer")],
		["start_walkthrough", walkthrough],
		["navigate_walkthrough", walkthrough],
		...lspToolRequirements.map(({ name, needsReview }): [string, boolean] =>
			[name, lsp && (!needsReview || Boolean(client?.supportsReviews))]),
	]);
}

export function editorCapabilities(client: IdeClient | null, activeNames: string[]): string[] {
	if (!client?.isConnected()) return [];
	const active = new Set(activeNames);
	const supported = available(client);
	const usable = (name: string) => active.has(name) && supported.get(name);
	const capabilities: string[] = [];
	if (usable("start_code_review") && usable("navigate_code_review")) capabilities.push("code_review");
	if (usable("start_walkthrough") && usable("navigate_walkthrough")) capabilities.push("walkthrough");
	if (usable("reveal_file")) capabilities.push("reveal_file");
	if (usable("read_editor_buffer")) capabilities.push("read_editor_buffer");
	if (lspToolRequirements.some(({ name }) => usable(name))) capabilities.push("language_server");
	if ((active.has("edit") || active.has("write")) && (client.supportsReviews || client.supportsTool("openDiff"))) {
		capabilities.push("edit_review");
	}
	return capabilities;
}

export function presentationGuidance(capabilities: string[]): string | undefined {
	if (!capabilities.some((c) => ["walkthrough", "reveal_file", "edit_review"].includes(c))) return;
	const rules = [
		"When a new task would benefit from interactive IDE presentation as an alternative to a written answer, ask once whether to use the IDE or chat, then wait for the choice. Offer only capabilities listed in <ide_connection>.",
		"Honor an explicit choice immediately and keep it for this task and follow-ups. Do not ask for ordinary questions, background investigation, tool lookups, requested edits or jumps, or navigation within a tour. The choice never replaces tool approvals or edit review.",
	];
	if (capabilities.includes("walkthrough")) {
		rules.push("For a code walkthrough, guided tour or step-by-step execution path with no stated preference, offer an interactive IDE walkthrough or a written walkthrough before giving either. For IDE, verify source locations and use start_walkthrough with ordered stops and useful notes, not a series of reveals. For chat, explain in text without navigating.");
	}
	return rules.join("\n");
}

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
		// A restricted session must not offer a tour it cannot navigate.
		const canMove = active.has("navigate_walkthrough") || hidden.has("navigate_walkthrough");
		for (const [name, enabled] of available(client)) {
			const canReview = active.has("read") && (active.has("navigate_code_review") || hidden.has("navigate_code_review"));
			expose(name, enabled && (name !== "start_walkthrough" || canMove) && (name !== "start_code_review" || canReview));
		}
		if (changed) pi.setActiveTools([...active]);
	};
}
