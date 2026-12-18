import assert from "node:assert/strict";
import { test } from "node:test";
import { connectIde, plugin, setup } from "./helpers/environment.mjs";
import { decode } from "./helpers/contracts.mjs";
import { reviewHistory } from "./helpers/review-history.mjs";
import { reviewRange } from "../review-range.ts";

const options = { skip: !plugin, timeout: 30000 };

async function session(t) {
	const env = await setup(t, plugin, undefined, { editorOnly: true });
	await reviewHistory(env.workspace);
	const range = await reviewRange(env.workspace, "main", "topic");
	await env.runLua("vim.o.lines=60;vim.o.columns=200");
	const ide = await connectIde(t, env.lockDir);
	const call = async (action, revision, args = {}) => decode("codeReview", await ide.callTool("codeReview", { id: "progress", action, revision, ...args }, 5000));
	await call("start", undefined, { range });
	await env.runLua(`review=require('pi-ide.code_review');tree=vim.api.nvim_get_current_buf();msgs={}
		local n=vim.notify;vim.notify=function(m,...) msgs[#msgs+1]=tostring(m) end`);
	const status = () => call("status");
	const key = async k => { await env.runLua(`vim.api.nvim_set_current_win(vim.fn.bufwinid(tree));vim.api.nvim_feedkeys(vim.keycode('${k}'),'mx',false)`); return status(); };
	const lines = async () => JSON.parse(await env.remote("vim.json.encode(vim.api.nvim_buf_get_lines(tree,0,-1,false))"));
	return { ...env, range, call, status, key, lines };
}

test("]u and [u move to the nearest unreviewed hunk in the current scope, without wrapping", options, async t => {
	const e = await session(t);
	// Mark hunks 2 and 3 reviewed.
	for (const index of [2, 3]) { const pos = await e.call("jump", (await e.status()).revision, { index }); await e.call("mark", pos.revision); }
	let pos = await e.call("jump", (await e.status()).revision, { index: 1 });
	pos = await e.key("]u");
	assert.equal(pos.index, 4, "skips the reviewed hunks 2 and 3");
	pos = await e.key("[u");
	assert.equal(pos.index, 1);
	await e.key("[u");
	assert.match(await e.remote("msgs[#msgs]"), /No unreviewed hunk in that direction/);
	// From an overview, ]u starts at the first unreviewed hunk of the scope.
	await e.runLua("review.command('overview')");
	pos = await e.key("]u");
	assert.equal(pos.index, 1);
	// All changes is its own scope: choosing it opens its overview, and ]u enters its first hunk.
	const commitStops = e.range.commits.reduce((n, c) => n + c.hunks.length, 0);
	await e.runLua("review.command('commit', 0)");
	pos = await e.status();
	assert.equal(pos.overview, true); assert.equal(pos.commit, 0);
	pos = await e.key("]u");
	assert.equal(pos.index, commitStops + 1);
	pos = await e.call("mark", pos.revision);
	pos = await e.key("]u");
	assert.equal(pos.index, commitStops + 2);
	pos = await e.key("[u");
	assert.equal(pos.index, commitStops + 2, "the only earlier hunk in All changes is reviewed, and commit hunks are another scope");
	assert.match(await e.remote("msgs[#msgs]"), /No unreviewed hunk/);
});

test("commit rows show reviewed progress, and a fully reviewed commit shows a check", options, async t => {
	const e = await session(t);
	let rows = await e.lines();
	assert.ok(!rows.some(l => /Ignore stale search.*\d\/\d/.test(l)), "no progress before any mark");
	let pos = await e.call("jump", (await e.status()).revision, { index: 1 });
	pos = await e.call("mark", pos.revision);
	rows = await e.lines();
	assert.match(rows.find(l => l.includes("Ignore stale search")), /1\/2\s/);
	pos = await e.call("jump", pos.revision, { index: 2 });
	await e.call("mark", pos.revision);
	rows = await e.lines();
	assert.match(rows.find(l => l.includes("Ignore stale search")), /✓\s/);
	// The Commits drawer shows the same progress.
	await e.runLua("vim.cmd('PiReview layout stacked')");
	const drawer = JSON.parse(await e.remote(`(function() for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do local i=require('pi-ide.owned_buffers').info(vim.api.nvim_win_get_buf(w))
		if i and i.role=='commits' then return vim.json.encode(vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(w),0,-1,false)) end end end)()`));
	assert.match(drawer.find(l => l.includes("Ignore stale search")), /✓/);
});

test("reviewed marks persist across reviews of the same range, and never reapply to a changed hunk", options, async t => {
	const env = await setup(t, plugin, undefined, { editorOnly: true });
	const { git } = await reviewHistory(env.workspace);
	await env.runLua("vim.o.lines=60;vim.o.columns=200");
	const ide = await connectIde(t, env.lockDir);
	let id = 0;
	const open = async () => {
		const review = `again-${++id}`;
		const call = async (action, revision, args = {}) => decode("codeReview", await ide.callTool("codeReview", { id: review, action, revision, ...args }, 5000));
		await call("start", undefined, { range: await reviewRange(env.workspace, "main", "topic") });
		return call;
	};
	let call = await open();
	for (const index of [1, 4, 8]) { const pos = await call("jump", (await call("status")).revision, { index }); await call("mark", pos.revision); }
	let pos = await call("status");
	await call("end", pos.revision);
	call = await open();
	assert.deepEqual(JSON.parse(await env.remote("vim.json.encode(vim.tbl_keys(require('pi-ide.code_review')._marks()))")).map(Number).sort((a, b) => a - b), [1, 4, 8]);
	// Unmarking is remembered too.
	pos = await call("jump", (await call("status")).revision, { index: 4 });
	pos = await call("mark", pos.revision);
	await call("end", pos.revision);
	// Rewrite the last commit: its hunks and the branch tip no longer match saved marks.
	await git("switch", "-q", "topic");
	await git("commit", "-q", "--amend", "-m", "Test out-of-order replies (reworded)");
	await git("switch", "-q", "main");
	call = await open();
	const marks = JSON.parse(await env.remote("vim.json.encode(vim.tbl_keys(require('pi-ide.code_review')._marks()))")).map(Number).sort((a, b) => a - b);
	assert.deepEqual(marks, [1], "hunk 4 was unmarked; the rewritten tip drops the All changes mark; commit 1 keeps its mark");
	await call("end", (await call("status")).revision);
});
