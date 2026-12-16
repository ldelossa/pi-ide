import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
export type Hunk = { path: string; status: string; start: number; line: number; patch: string };
export type ReviewCommit = { oid: string; parent: string; subject: string; hunks: Hunk[] };
export type ReviewRange = { root: string; base: string; head: string; commits: ReviewCommit[] };

// -z and --raw supply exact paths independently of Git's quoted patch headers.
function hunks(diff: string): Hunk[] {
	const split = diff.indexOf("\0\0");
	if (split < 0) throw new Error("Expected a non-empty text diff for each commit.");
	const raw = diff.slice(0, split).split("\0");
	const files = diff.slice(split + 2).split(/^diff --git /m).slice(1);
	if (files.length * 2 !== raw.length) throw new Error("Cannot match patch headers to changed files.");
	return files.flatMap((file, i) => {
		const path = raw[i * 2 + 1];
		const meta = /^:(?:100(?:644|755)|000000) (?:100(?:644|755)|000000) \w+ \w+ ([AMD])$/.exec(raw[i * 2]);
		if (!meta || /[\x00-\x1f\x7f]/.test(path) || path.split("/").some(p => !p || p === ".." || p === ".")) {
			throw new Error("Only ordinary files with printable paths are supported.");
		}
		const patches = file.split(/^@@ /m).slice(1);
		if (!patches.length) throw new Error(`No text hunks in ${path} (binary, mode-only or empty file).`);
		return patches.map(body => {
			const match = /^-\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(body);
			if (!match) throw new Error(`Invalid patch in ${path}`);
			const start = Math.max(1, Number(match[1]));
			const context = body.split("\n").slice(1).findIndex(l => l.startsWith("+") || l.startsWith("-"));
			if (context < 0) throw new Error(`No changes in hunk for ${path}`);
			return { path, status: meta[1], start, line: start + context, patch: `@@ ${body}` };
		});
	});
}

export async function reviewRange(cwd: string, from: string, to: string, signal?: AbortSignal): Promise<ReviewRange> {
	const git = async (...args: string[]) => {
		const { stdout } = await exec("git", ["--no-replace-objects", "--no-lazy-fetch", ...args], {
			cwd, signal, encoding: "buffer", timeout: 10000, maxBuffer: 1024 * 1024,
		});
		return new TextDecoder("utf-8", { fatal: true }).decode(stdout);
	};
	const root = await realpath((await git("rev-parse", "--show-toplevel")).trimEnd());
	const pin = async (ref: string) => {
		if (!ref || /^-|[\s\0:]/.test(ref)) throw new Error("Expected a local commit or ref.");
		return (await git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`)).trim();
	};
	const base = await pin(from), head = await pin(to);
	const log = await git("log", "--no-show-signature", "--reverse", "-31", "--format=%H%x00%P%x00%s", `${base}..${head}`, "--");
	const rows = log.trimEnd().split("\n");
	if (!log || rows.length > 30) throw new Error("Choose a linear range of 1–30 commits, excluding the base.");
	const commits: ReviewCommit[] = [];
	let previous = base;
	let size = 0;
	for (const row of rows) {
		const [oid, parent, subject = ""] = row.split("\0");
		if (parent !== previous) throw new Error("Expected a linear range from an ancestor to its descendant, without merges.");
		const patch = await git("diff", "--no-relative", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames",
			"--raw", "-z", "--patch", "--unified=3", parent, oid, "--");
		size += Buffer.byteLength(patch);
		if (size > 512 * 1024) throw new Error("Choose a smaller range (512 KiB of patches maximum).");
		commits.push({ oid, parent, subject: subject.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 180), hunks: hunks(patch) });
		previous = oid;
	}
	if (previous !== head) throw new Error("Could not pin the requested range.");
	return { root, base, head, commits };
}
