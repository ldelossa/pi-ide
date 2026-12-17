import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ReviewCommit } from "./review-range.ts";

const exec = promisify(execFile);
export const REVIEW_FILE_BYTES = 24 * 1024;
export type ReviewFileContext = {
	path: string; oid: string; side: "commit" | "parent"; totalLines?: number;
	ranges: { start: number; end: number; text: string }[]; truncated: boolean; unavailable?: string;
};

export function utf8Prefix(text: string, bytes: number): string {
	const buf = Buffer.from(text);
	let end = Math.max(0, Math.min(bytes, buf.length));
	while (end > 0 && end < buf.length && (buf[end] & 0xc0) === 0x80) end--;
	return buf.subarray(0, end).toString("utf8");
}

// Evidence comes only from immutable pinned blobs, never the current checkout.
// Bound the read as well as the model payload; oversized/unavailable evidence is
// explicit, not silently substituted with working-tree or neighboring content.
export async function reviewFileContext(root: string, commit: ReviewCommit, path: string, signal?: AbortSignal): Promise<ReviewFileContext> {
	const hunks = commit.hunks.filter(h => h.path === path);
	if (!hunks.length || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(commit.oid) || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(commit.parent)) {
		throw new Error("Invalid pinned review file.");
	}
	const side = hunks[0].status === "D" ? "parent" : "commit";
	const oid = side === "parent" ? commit.parent : commit.oid;
	const result: ReviewFileContext = { path, oid, side, ranges: [], truncated: false };
	let text: string;
	try {
		const { stdout } = await exec("git", ["--no-replace-objects", "--no-lazy-fetch", "cat-file", "blob", `${oid}:${path}`], {
			cwd: root, signal, encoding: "buffer", timeout: 10000, maxBuffer: 1024 * 1024,
		});
		text = new TextDecoder("utf-8", { fatal: true }).decode(stdout);
		if (text.includes("\0")) throw new Error("Binary file");
	} catch (error) {
		signal?.throwIfAborted();
		return { ...result, truncated: true, unavailable: "Pinned file unavailable, non-text, or exceeds the 1 MiB read limit." };
	}
	const lines = text.split("\n");
	if (lines.at(-1) === "") lines.pop();
	result.totalLines = lines.length;
	const windows = [[0, Math.min(60, lines.length)], ...hunks.map(h => {
		const line = side === "parent" ? Number(h.patch.match(/^@@ -(\d+)/)?.[1] ?? 1) : h.line;
		return [Math.max(0, line - 61), Math.min(lines.length, line + 60)];
	})].sort((a, b) => a[0] - b[0]);
	const merged: number[][] = [];
	for (const window of windows) {
		const last = merged.at(-1);
		if (last && last[1] >= window[0]) last[1] = Math.max(last[1], window[1]);
		else merged.push([...window]);
	}
	const perRange = Math.floor(REVIEW_FILE_BYTES / Math.max(1, merged.length));
	for (const [start, end] of merged) {
		const full = lines.slice(start, end).join("\n");
		const excerpt = utf8Prefix(full, perRange);
		if (!excerpt) continue;
		result.ranges.push({ start: start + 1, end: start + excerpt.split("\n").length, text: excerpt });
		if (excerpt !== full) result.truncated = true;
	}
	if (merged.length !== 1 || merged[0][0] !== 0 || merged[0][1] !== lines.length) result.truncated = true;
	return result;
}
