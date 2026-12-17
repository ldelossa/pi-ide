import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { reviewHistory } from "./helpers/review-history.mjs";
import { reviewRange } from "../review-range.ts";

const exec = promisify(execFile);

test("All changes coalesces the range from base to tip with local commit provenance", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-ide-all-"));
	const { base, head } = await reviewHistory(dir);
	const range = await reviewRange(dir, "main", "topic");
	const all = range.all;
	assert.ok(all);
	assert.equal(all.oid, head);
	assert.equal(all.parent, base);
	assert.equal(all.subject, "All changes");
	assert.match(all.message, /1\. Ignore stale search replies\n2\. Cancel superseded requests\n3\. Test out-of-order replies/);
	// Same shape as `git diff base head`, independently of per-commit hunks.
	const { stdout } = await exec("git", ["diff", "--stat=200", base, head], { cwd: dir });
	for (const path of ["search.js", "transport.js", "search.test.mjs", "manual test.txt"]) assert.ok(stdout.includes(path));
	const summary = all.hunks.map(h => [h.status, h.path, h.line, h.commits]);
	assert.deepEqual(summary, [
		["D", "manual test.txt", 1, [3]],
		["M", "search.js", 4, [1, 2]],
		["M", "search.js", 15, [1, 2]],
		["A", "search.test.mjs", 1, [3]],
		["M", "transport.js", 1, [2]],
	]);
	// Per-commit hunks never carry combined provenance.
	assert.ok(range.commits.every(c => c.hunks.every(h => h.commits === undefined)));
});

test("All changes is omitted for single commits and for changes that cancel out", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-ide-all-"));
	await reviewHistory(dir);
	assert.equal((await reviewRange(dir, "topic~1", "topic")).all, undefined);
	const git = (...args) => exec("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false",
		"-c", "user.name=Review Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd: dir });
	await git("switch", "-qc", "revert", "topic");
	await writeFile(join(dir, "transport.js"), "export const changed = true;\n");
	await git("commit", "-qam", "Change transport");
	await git("checkout", "topic", "--", "transport.js");
	await git("commit", "-qam", "Restore transport");
	const range = await reviewRange(dir, "topic", "revert");
	assert.equal(range.commits.length, 2);
	assert.equal(range.all, undefined);
});

import { connectIde, plugin, setup } from "./helpers/environment.mjs";
import { decode } from "./helpers/contracts.mjs";

const editor = { skip: !plugin, timeout: 30000 };

async function session(t) {
	const env = await setup(t, plugin, undefined, { editorOnly: true });
	const history = await reviewHistory(env.workspace);
	const range = await reviewRange(env.workspace, "main", "topic");
	await env.runLua("vim.o.lines=70;vim.o.columns=200");
	const ide = await connectIde(t, env.lockDir);
	const call = async (action, revision, args = {}) => decode("codeReview", await ide.callTool("codeReview", { id: "all", action, revision, ...args }, 5000));
	await call("start", undefined, { range });
	await env.runLua("tree=vim.api.nvim_get_current_buf();review=require('pi-ide.code_review')");
	const lines = async () => JSON.parse(await env.remote("vim.json.encode(vim.api.nvim_buf_get_lines(tree,0,-1,false))"));
	const head = async () => (await history.git("rev-parse", "HEAD"));
	return { ...env, ...history, range, call, lines, head };
}

test("All changes is a root scope: tip checkout, own numbering, marks and scope-local navigation", editor, async t => {
	const e = await session(t);
	const commitStops = e.range.commits.reduce((n, c) => n + c.hunks.length, 0);
	let rows = await e.lines();
	assert.match(rows[1], /^▸ ◆  All changes/);
	assert.ok(rows.findIndex(l => l.includes("All changes")) < rows.findIndex(l => l.includes("Ignore stale")));
	// Overview of the combined scope previews without switching HEAD (a local tree action).
	await e.runLua("review.command('commit',0)");
	let pos = await e.call("status");
	assert.equal(pos.commit, 0); assert.equal(pos.overview, true);
	assert.match(await e.remote("vim.wo[review.source_window(vim.api.nvim_get_current_win())].winbar"), /All changes/);
	// First combined hunk: deleted file, checked out at the branch tip.
	pos = await e.call("next", pos.revision);
	assert.equal(pos.index, commitStops + 1); assert.equal(pos.commit, 0);
	assert.equal(await e.head(), e.range.head);
	rows = await e.lines();
	assert.match(rows.find(l => l.includes("All changes")), /^▾ ◆  All changes/);
	assert.match(rows.find(l => l.includes("branch tip")), /^  │  [0-9a-f]{8} · branch tip/);
	assert.match(rows.find(l => l.includes("L4 ")), /\s1,2\s/, "provenance tag on the combined hunk");
	assert.ok(!rows.some(l => /^\s+[├└]─ .*Ignore stale/.test(l)));
	// Marks and counts are per scope.
	pos = await e.call("mark", pos.revision);
	assert.equal(pos.reviewed, 1);
	assert.match(await e.remote("vim.wo[vim.fn.win_getid(vim.fn.bufwinnr(tree))].winbar"), /1\/5 reviewed/);
	await assert.rejects(e.call("back", pos.revision), /No hunk in that direction/);
	pos = await e.call("jump", pos.revision, { index: commitStops + 5 });
	await assert.rejects(e.call("next", pos.revision), /No hunk in that direction/);
	pos = await e.call("jump", pos.revision, { index: commitStops });
	assert.equal(pos.commit, 3); assert.equal(pos.reviewed, 0);
	await assert.rejects(e.call("next", pos.revision), /No hunk in that direction/);
	assert.equal(await e.head(), e.range.commits[2].oid);
	await e.call("end", pos.revision);
});

test("All changes compares the branch tip with the range base in paired layouts", editor, async t => {
	const e = await session(t);
	const commitStops = e.range.commits.reduce((n, c) => n + c.hunks.length, 0);
	const index = commitStops + 1 + e.range.all.hunks.findIndex(h => h.path === "search.js" && h.line === 15);
	let pos = await e.call("jump", 0, { index });
	await e.call("note", pos.revision, { note: "Generation guard and cancellation together." });
	await e.runLua("vim.cmd('PiReview layout split')");
	const state = JSON.parse(await e.remote(`(function()local owned=require('pi-ide.owned_buffers');local out={}
		for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0))do local b=vim.api.nvim_win_get_buf(w);local i=owned.info(b)
			if i and i.role=='parent' then out.parent=vim.api.nvim_buf_get_name(b);out.lines=vim.api.nvim_buf_get_lines(b,0,-1,false)end
			if i and i.role=='commits' then out.commits=vim.api.nvim_buf_get_lines(b,0,-1,false)end
			if require('pi-ide.review_note').is_window(w) then out.title=vim.wo[w].winbar end end
		return vim.json.encode(out)end)()`));
	assert.ok(state.parent.includes(e.range.base), "parent pane shows the range base");
	assert.ok(!state.lines.some(l => l.includes("generation")), "base version has neither guard nor cancellation");
	assert.ok(state.commits.some(l => l.includes("All changes")));
	assert.match(state.title, /All changes · Hunk 3\/5/);
	await e.call("end", (await e.call("status")).revision);
});

test("review commits carry sanitized author, committer and strict ISO dates for display", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-ide-meta-"));
	await reviewHistory(dir);
	const range = await reviewRange(dir, "main", "topic");
	for (const c of range.commits) {
		assert.equal(c.author, "Review Fixture");
		assert.equal(c.authorEmail, "fixture@example.invalid");
		assert.match(c.authorDate, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:Z|[+-]\d\d:\d\d)$/);
		assert.equal(c.committer, "Review Fixture");
		assert.ok(c.committerDate);
	}
	assert.equal(range.all.author, undefined, "All changes is not an authored commit");
});

test("trailers are parsed by Git, sanitized, and removed from the displayed description only", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-ide-trailers-"));
	await reviewHistory(dir);
	const git = (...args) => exec("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false",
		"-c", "user.name=Review Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd: dir });
	await git("switch", "-qc", "trailers", "topic");
	await writeFile(join(dir, "transport.js"), "export const one = 1;\n");
	await git("commit", "-qam", [
		"Use a constant transport", "",
		"The body mentions Signed-off-by: in passing and must stay intact.", "",
		"Co-authored-by: Ada Lovelace <ada@example.com>",
		"Co-authored-by: Grace Hopper <grace@example.com>",
		"Signed-off-by: Review Fixture <fixture@example.invalid>",
		"Fixes: #42",
	].join("\n"));
	await writeFile(join(dir, "transport.js"), "export const two = 2;\n");
	await git("commit", "-qam", "No trailers here\n\nJust a body.");
	const range = await reviewRange(dir, "topic", "trailers");
	const [first, second] = range.commits;
	assert.deepEqual(first.trailers, [
		{ key: "Co-authored-by", value: "Ada Lovelace <ada@example.com>" },
		{ key: "Co-authored-by", value: "Grace Hopper <grace@example.com>" },
		{ key: "Signed-off-by", value: "Review Fixture <fixture@example.invalid>" },
		{ key: "Fixes", value: "#42" },
	]);
	assert.equal(first.description, "Use a constant transport\n\nThe body mentions Signed-off-by: in passing and must stay intact.");
	assert.match(first.message, /Fixes: #42$/, "the original message, used for prompts, keeps its trailers");
	assert.equal(second.trailers, undefined);
	assert.equal(second.description, undefined);
});
