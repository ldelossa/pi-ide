import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
// commits: 1-based numbers of range commits that contributed to a combined hunk.
export type Hunk = { path: string; status: string; start: number; line: number; patch: string; commits?: number[] };
export type ReviewCommit = { oid: string; parent: string; subject: string; message: string; messageTruncated?: boolean; hunks: Hunk[];
	// Changed paths shown as non-navigable placeholders (binary, symlink, submodule, …).
	skipped?: { path: string; reason: string }[];
	author?: string; authorEmail?: string; authorDate?: string; committer?: string; committerEmail?: string; committerDate?: string;
	// Display only: Git trailers, and the message without its trailer block.
	trailers?: { key: string; value: string }[]; description?: string };
// all: every commit coalesced, base to tip, like a pull request's file view.
export type ReviewRange = { root: string; base: string; head: string; commits: ReviewCommit[]; all?: ReviewCommit };

// A changed path the review cannot show as text hunks; listed, never navigable.
export type Skipped = { path: string; reason: string };
type Change = { hunks: Hunk[]; skipped: Skipped[] };

const printable = (path: string) => !/[\x00-\x1f\x7f]/.test(path);
const display = (path: string) => path.replace(/[\x00-\x1f\x7f]/g, "?").slice(0, 400);

// Classify each changed path from --raw first, so only ordinary text files are
// requested as patches and unsupported ones become placeholders, not failures.
function entries(raw: string) {
	const parts = raw.split("\0");
	const result: { path: string; status: string; reason?: string }[] = [];
	for (let i = 0; i + 1 < parts.length; i += 2) {
		const meta = /^:(\d{6}) (\d{6}) \w+ \w+ ([A-Z])\d*$/.exec(parts[i]);
		const path = parts[i + 1];
		if (!meta || !path) continue;
		const [, from, to, status] = meta;
		const modes = [from, to].filter(m => m !== "000000");
		let reason: string | undefined;
		if (path.split("/").some(p => !p || p === ".." || p === ".")) throw new Error("Refusing an unsafe path from Git.");
		if (!printable(path)) reason = "unprintable path";
		else if (modes.includes("160000")) reason = "submodule";
		else if (modes.includes("120000")) reason = "symlink";
		else if (status === "T") reason = "type change";
		else if (!"AMD".includes(status) || modes.some(m => m !== "100644" && m !== "100755")) reason = "unsupported change";
		result.push({ path, status, reason });
	}
	return result;
}

// -z and --raw supply exact paths independently of Git's quoted patch headers.
function hunks(diff: string): Change {
	const split = diff.indexOf("\0\0");
	if (split < 0) throw new Error("Expected a text diff for the selected files.");
	const raw = diff.slice(0, split).split("\0");
	const files = diff.slice(split + 2).split(/^diff --git /m).slice(1);
	if (files.length * 2 !== raw.length) throw new Error("Cannot match patch headers to changed files.");
	const skipped: Skipped[] = [];
	const result = files.flatMap((file, i) => {
		const path = raw[i * 2 + 1];
		const meta = /^:(?:100(?:644|755)|000000) (?:100(?:644|755)|000000) \w+ \w+ ([AMD])$/.exec(raw[i * 2]);
		if (!meta || !printable(path)) throw new Error("Only ordinary files with printable paths are supported.");
		const patches = file.split(/^@@ /m).slice(1);
		if (!patches.length) {
			const head = file.split("\n").slice(0, 8).join("\n");
			skipped.push({ path, reason: /^Binary files /m.test(file) ? "binary" : /^old mode /m.test(head) ? "mode change" : "empty file" });
			return [];
		}
		return patches.map(body => {
			const match = /^-\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(body);
			if (!match) throw new Error(`Invalid patch in ${path}`);
			const start = Math.max(1, Number(match[1]));
			const context = body.split("\n").slice(1).findIndex(l => l.startsWith("+") || l.startsWith("-"));
			if (context < 0) throw new Error(`No changes in hunk for ${path}`);
			return { path, status: meta[1], start, line: start + context, patch: `@@ ${body}` };
		});
	});
	return { hunks: result, skipped };
}

type Git = (...args: string[]) => Promise<string>;
const diffArgs = ["diff", "--no-relative", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "-z", "--unified=3"];

// One commit (or base..tip) as reviewable hunks plus skipped placeholders.
async function change(git: Git, from: string, to: string): Promise<Change & { bytes: number }> {
	const listed = entries(await git(...diffArgs, "--raw", from, to, "--"));
	const skipped: Skipped[] = listed.filter(e => e.reason).map(e => ({ path: display(e.path), reason: e.reason! }));
	const text = listed.filter(e => !e.reason).map(e => e.path);
	if (!text.length) return { hunks: [], skipped, bytes: 0 };
	const patch = await git(...diffArgs, "--raw", "--patch", from, to, "--", ...text.map(path => `:(literal)${path}`));
	const parsed = hunks(patch);
	return { hunks: parsed.hunks, skipped: [...skipped, ...parsed.skipped], bytes: Buffer.byteLength(patch) };
}

// Git parses trailers itself (%(trailers:only,unfold)); keep them display-only.
export type Trailer = { key: string; value: string };
function parseTrailers(raw = ""): Trailer[] {
	const result: Trailer[] = [];
	for (const entry of raw.split("\x1f")) {
		const match = /^([A-Za-z0-9][A-Za-z0-9-]{0,63}):\s*(.*)$/.exec(entry.trim());
		if (!match) continue;
		const value = Array.from(match[2].replace(/[\x00-\x1f\x7f]/g, " ")).slice(0, 240).join("").trim();
		if (value) result.push({ key: match[1], value });
		if (result.length >= 30) break;
	}
	return result;
}

// Drop the final paragraph only when it is exactly the parsed trailer block
// (allowing folded continuation lines); otherwise keep the message unchanged.
function withoutTrailers(message: string, trailers: Trailer[]) {
	if (!trailers.length) return message;
	const lines = message.replace(/\s+$/, "").split("\n");
	let start = lines.length;
	while (start > 0 && lines[start - 1].trim() !== "") start--;
	if (start === 0) return message;
	const block = lines.slice(start);
	const wanted = trailers.map(t => `${t.key.toLowerCase()}:${t.value.replace(/\s+/g, " ")}`);
	const found: string[] = [];
	for (const line of block) {
		if (/^\s/.test(line) && found.length) {
			found[found.length - 1] += " " + line.trim();
			continue;
		}
		const match = /^([A-Za-z0-9][A-Za-z0-9-]*):\s*(.*)$/.exec(line);
		if (!match) return message;
		found.push(`${match[1].toLowerCase()}:${match[2].trim()}`);
	}
	const normal = found.map(f => f.replace(/\s+/g, " "));
	if (normal.length !== wanted.length || normal.some((f, i) => !f.startsWith(wanted[i].slice(0, Math.min(wanted[i].length, 200))))) return message;
	return lines.slice(0, start).join("\n").replace(/\s+$/, "");
}

// Author/committer identity and strict ISO dates, for display only.
function identity([author, authorEmail, authorDate, committer, committerEmail, committerDate]: string[]) {
	const text = (value = "", limit = 160) => Array.from(value.replace(/[\x00-\x1f\x7f]/g, " ")).slice(0, limit).join("").trim();
	const date = (value = "") => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:Z|[+-]\d\d:\d\d)$/.test(value) ? value : undefined;
	return { author: text(author), authorEmail: text(authorEmail), authorDate: date(authorDate),
		committer: text(committer), committerEmail: text(committerEmail), committerDate: date(committerDate) };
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
	const log = await git("log", "--no-show-signature", "--reverse", "-31",
		"--format=%H%x00%P%x00%s%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%(trailers:only,unfold,separator=%x1f)", `${base}..${head}`, "--");
	const rows = log.trimEnd().split("\n");
	if (!log || rows.length > 30) throw new Error("Choose a linear range of 1–30 commits, excluding the base.");
	const commits: ReviewCommit[] = [];
	let previous = base;
	let size = 0;
	for (const row of rows) {
		const [oid, parent, subject = "", ...people] = row.split("\0");
		if (parent !== previous) throw new Error("Expected a linear range from an ancestor to its descendant, without merges.");
		const changed = await change(git, parent, oid);
		size += changed.bytes;
		if (size > 512 * 1024) throw new Error("Choose a smaller range (512 KiB of patches maximum).");
		const rawMessage = (await git("show", "-s", "--no-show-signature", "--no-notes", "--format=%B", oid, "--")).trimEnd();
		const message = Array.from(rawMessage).slice(0, 4096).join("");
		const trailers = parseTrailers(people[6]);
		const description = withoutTrailers(message, trailers);
		commits.push({ oid, parent, subject: subject.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 180),
			message, messageTruncated: message !== rawMessage, ...identity(people),
			...(trailers.length ? { trailers, ...(description !== message ? { description } : {}) } : {}),
			hunks: changed.hunks, ...(changed.skipped.length ? { skipped: changed.skipped } : {}) });
		previous = oid;
	}
	if (previous !== head) throw new Error("Could not pin the requested range.");
	if (commits.every(c => !c.hunks.length)) throw new Error("No reviewable text changes in this range (only binary, symlink, submodule or mode changes).");
	return { root, base, head, commits, all: await combined(git, base, head, commits, signal) };
}


// New-side (+) and old-side (-) line numbers changed by one hunk.
function changedLines(patch: string) {
	const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(patch);
	const added: number[] = [], deleted: number[] = [];
	if (!header) return { added, deleted };
	let old = Number(header[1]), now = Number(header[2]);
	for (const line of patch.split("\n").slice(1)) {
		if (line.startsWith("+")) added.push(now++);
		else if (line.startsWith("-")) deleted.push(old++);
		else if (line.startsWith(" ")) { old++; now++; }
	}
	return { added, deleted };
}

function runs(lines: number[]) {
	const result: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		let j = i;
		while (j + 1 < lines.length && lines[j + 1] === lines[j] + 1) j++;
		result.push("-L", `${lines[i]},${lines[j]}`);
		i = j;
	}
	return result;
}

function blamed(porcelain: string) {
	const oids = new Set<string>();
	for (const line of porcelain.split("\n")) {
		const match = /^([0-9a-f]{40}|[0-9a-f]{64}) \d+ \d+/.exec(line);
		if (match) oids.add(match[1]);
	}
	return oids;
}

// Provenance is local Git history only: blame added lines at the tip, and
// reverse-blame deleted lines from the base. In a linear range the commit
// after a line's last appearance is the one that deleted it.
async function provenance(git: Git, base: string, head: string, commits: ReviewCommit[], hunk: Hunk) {
	const number = new Map(commits.map((c, i) => [c.oid, i + 1]));
	const result = new Set<number>();
	const { added, deleted } = changedLines(hunk.patch);
	if (added.length && hunk.status !== "D") {
		const out = await git("blame", "--porcelain", ...runs(added), `${base}..${head}`, "--", hunk.path);
		for (const oid of blamed(out)) { const n = number.get(oid); if (n) result.add(n); }
	}
	if (deleted.length && hunk.status !== "A") {
		const out = await git("blame", "--porcelain", "--reverse", ...runs(deleted), `${base}..${head}`, "--", hunk.path);
		for (const oid of blamed(out)) {
			const last = oid === base ? 0 : number.get(oid);
			if (last !== undefined && last < commits.length) result.add(last + 1);
		}
	}
	return [...result].sort((a, b) => a - b);
}

async function combined(git: Git, base: string, head: string, commits: ReviewCommit[], signal?: AbortSignal) {
	if (commits.length < 2) return undefined;
	let all: Hunk[], skipped: Skipped[];
	try {
		const changed = await change(git, base, head);
		if (!changed.hunks.length || changed.bytes > 512 * 1024) return undefined;
		all = changed.hunks;
		skipped = changed.skipped;
	} catch {
		// Changes that cancel out, or combined diffs outside the supported shape, simply omit the view.
		signal?.throwIfAborted();
		return undefined;
	}
	// Bound local history work; without provenance the view is still useful.
	if (all.length <= 60) {
		for (const hunk of all) {
			signal?.throwIfAborted();
			try {
				const numbers = await provenance(git, base, head, commits, hunk);
				if (numbers.length) hunk.commits = numbers;
			} catch { signal?.throwIfAborted(); }
		}
	}
	const message = commits.map((c, i) => `${i + 1}. ${c.subject}`).join("\n");
	return { oid: head, parent: base, subject: "All changes", message, hunks: all, ...(skipped.length ? { skipped } : {}) } satisfies ReviewCommit;
}
