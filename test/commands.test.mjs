import assert from "node:assert/strict";
import { test } from "node:test";
import { connectIde, plugin, setup } from "./helpers/environment.mjs";
import { decode } from "./helpers/contracts.mjs";
import { reviewHistory } from "./helpers/review-history.mjs";
import { reviewRange } from "../review-range.ts";

const options = { skip: !plugin, timeout: 30000 };

async function editor(t) {
	const env = await setup(t, plugin, undefined, { editorOnly: true });
	await env.runLua("commands=require('pi-ide.commands')");
	const complete = async line => JSON.parse(await env.remote(`vim.json.encode(vim.fn.getcompletion(${JSON.stringify(line)}, 'cmdline'))`));
	const hint = line => env.remote(`tostring(commands.hint_text(${JSON.stringify(line)}))`);
	return { ...env, complete, hint };
}

test("three roots with subcommands; the old top-level commands are gone", options, async t => {
	const e = await editor(t);
	for (const name of ["Pi", "PiReview", "PiWalk"]) assert.equal(await e.remote(`vim.fn.exists(':${name}')`), "2", name);
	for (const name of ["PiStart", "PiStop", "PiStatus", "PiWalkNext", "PiWalkPrev", "PiWalkEnd", "PiWalkJump", "PiWalkDismiss", "PiWalkPeek", "PiWalkExplain", "PiWalkMore"]) {
		assert.equal(await e.remote(`vim.fn.exists(':${name}')`), "0", name);
	}
	for (const name of ["PiReviewNext", "PiReviewPrev", "PiReviewNextUnreviewed", "PiReviewExplain", "PiReviewMore", "PiWalkNext", "PiWalkPeek", "PiWalkExplain", "PiWalkMore"]) {
		assert.notEqual(await e.remote(`vim.fn.maparg('<Plug>(${name})','n')`), "", name);
	}
});

test("completion follows the word being typed: subcommands, then only that subcommand's arguments, then nothing", options, async t => {
	const e = await editor(t);
	assert.deepEqual(await e.complete("Pi "), ["start", "stop", "status"]);
	assert.deepEqual(await e.complete("PiReview "), ["next", "prev", "overview", "commit", "jump", "mark", "layout", "nav", "note", "more", "explain", "help", "end", "recover"]);
	assert.deepEqual(await e.complete("PiReview ne"), ["next"]);
	assert.deepEqual(await e.complete("PiReview next "), ["unreviewed"]);
	assert.deepEqual(await e.complete("PiReview next unreviewed "), [], "nothing after the last argument");
	assert.deepEqual(await e.complete("PiReview layout "), ["inline", "stacked", "split", "next"]);
	assert.deepEqual(await e.complete("PiReview layout s"), ["stacked", "split"]);
	assert.deepEqual(await e.complete("PiReview mark "), [], "no subcommands offered after a complete subcommand");
	assert.deepEqual(await e.complete("PiWalk "), ["next", "prev", "jump", "peek", "explain", "more", "end"]);
	assert.deepEqual(await e.complete("PiWalk peek "), []);
});

test("an inline hint describes the command, each subcommand and each argument", options, async t => {
	const e = await editor(t);
	assert.match(await e.hint("PiReview "), /control the code review .* · next  prev  overview/);
	assert.equal(await e.hint("PiReview ne"), 'next [unreviewed] · next hunk; "unreviewed" skips reviewed hunks');
	assert.equal(await e.hint("PiReview explain"), "explain · regenerate the hint or explanation (retry after a failure)");
	assert.match(await e.hint("PiReview layout "), /^inline: left tree.* · stacked: parent above.* · split: .* · next: cycle/);
	assert.equal(await e.hint("PiReview layout split"), "layout split · parent on the left, current version on the right");
	assert.equal(await e.hint("PiReview next unreviewed"), "next unreviewed · the next hunk not marked reviewed, in this scope");
	assert.equal(await e.hint("PiWalk peek"), "peek · show or hide the note peek");
	assert.equal(await e.hint("Pi status"), "status · show the server and connection status");
	assert.match(await e.hint("PiReview nope"), /^unknown subcommand/);
	assert.equal(await e.hint("edit foo"), "nil", "other commands get no hint");
	// The hint is a one-line float above the command line while typing, gone afterwards.
	await e.runLua(`vim.o.lines=30;vim.o.columns=120
		vim.api.nvim_feedkeys(':PiReview la', 'n', false)`);
	const shown = JSON.parse(await e.remote(`(function() vim.wait(200);local out={}
		for _,w in ipairs(vim.api.nvim_list_wins()) do local c=vim.api.nvim_win_get_config(w)
			if c.relative=='editor' and c.zindex==250 then out[#out+1]={row=c.row,text=vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(w),0,1,false)[1]} end end
		return vim.json.encode(out) end)()`));
	assert.equal(shown.length, 1); assert.match(shown[0].text, /layout NAME\|next · inline, stacked or split/);
	await e.runLua("vim.api.nvim_feedkeys(vim.keycode('<Esc>'), 'n', false)");
	assert.equal(await e.remote(`(function() vim.wait(100);for _,w in ipairs(vim.api.nvim_list_wins()) do if vim.api.nvim_win_get_config(w).zindex==250 then return 'open' end end;return 'closed' end)()`), "closed");
});

test(":PiReview with no subcommand prints usage; prev, back and old names still work", options, async t => {
	const env = await setup(t, plugin, undefined, { editorOnly: true });
	await reviewHistory(env.workspace);
	const range = await reviewRange(env.workspace, "main", "topic");
	const ide = await connectIde(t, env.lockDir);
	const call = async (action, revision, args = {}) => decode("codeReview", await ide.callTool("codeReview", { id: "cmd", action, revision, ...args }, 5000));
	await call("start", undefined, { range });
	await env.runLua("msgs={};vim.notify=function(m) msgs[#msgs+1]=tostring(m) end;vim.cmd('PiReview')");
	assert.match(await env.remote("msgs[#msgs]"), /^:PiReview — control the code review[\s\S]*prev \[unreviewed\]/);
	await env.runLua("vim.cmd('PiReview jump 3')");
	await env.runLua("vim.cmd('PiReview prev')");
	assert.equal((await call("status")).index, 2);
	await env.runLua("vim.cmd('PiReview back')");
	assert.equal((await call("status")).index, 1, "back is an alias of prev");
	let pos = await call("mark", (await call("status")).revision);
	await env.runLua("vim.cmd('PiReview jump 3'); vim.cmd('PiReview prev unreviewed')");
	assert.equal((await call("status")).index, 2);
	await env.runLua("vim.cmd('PiReview back_unreviewed')");
	assert.match(await env.remote("msgs[#msgs]"), /No unreviewed hunk/, "hunk 1 is reviewed");
	await env.runLua("vim.cmd('PiReview nope')");
	assert.match(await env.remote("msgs[#msgs]"), /^Unknown :PiReview subcommand "nope"/);
	await call("end", (await call("status")).revision);
	void pos;
});

test("R in review panes, Alt-r in the source and :PiReview explain send code_review_explain", options, async t => {
	const env = await setup(t, plugin, undefined, { editorOnly: true });
	await reviewHistory(env.workspace);
	const range = await reviewRange(env.workspace, "main", "topic");
	const ide = await connectIde(t, env.lockDir);
	const events = [];
	ide.onNotification = (method, params) => { if (method === "code_review_explain") events.push(params); };
	const call = async (action, revision, args = {}) => decode("codeReview", await ide.callTool("codeReview", { id: "re", action, revision, ...args }, 5000));
	await call("start", undefined, { range });
	await call("jump", 0, { index: 1 });
	await env.runLua(`local tree;for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do local i=require('pi-ide.owned_buffers').info(vim.api.nvim_win_get_buf(w));if i and i.role=='tree' then tree=w end end
		vim.api.nvim_set_current_win(tree);vim.api.nvim_feedkeys('R','mx',false)
		vim.api.nvim_set_current_win(require('pi-ide.code_review').source_window(tree));vim.api.nvim_feedkeys(vim.keycode('<M-r>'),'mx',false)
		vim.cmd('PiReview explain')`);
	await env.remote("vim.wait(200)");
	assert.deepEqual(events, [{ id: "re" }, { id: "re" }, { id: "re" }]);
	await call("end", (await call("status")).revision);
});

test("Pi regenerates the current hint when the editor asks (code_review_explain)", options, async t => {
	const env = await setup(t, plugin);
	await reviewHistory(env.workspace);
	const start = env.command("/ide-review main topic");
	const approve = await env.takeDialog("confirm");
	env.background.push({ text: "Commit prose." }, { text: "First hint." }, { text: "Regenerated hint." });
	approve(true); await start; await env.notification("Review open");
	const note = () => env.remote(`(function() for _,w in ipairs(vim.api.nvim_list_wins()) do if require('pi-ide.review_note').is_window(w) then
		return table.concat(vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(w),0,-1,false),' ') end end;return '' end)()`);
	await env.runLua('vim.cmd("PiReview jump 1")');
	assert.equal(await env.remote("vim.wait(4000,function() return require('pi-ide.review_note').is_open() end)"), "true");
	assert.match(await note(), /First hint/);
	await env.runLua('vim.cmd("PiReview explain")');
	assert.equal(await env.remote(`vim.wait(4000,function() for _,w in ipairs(vim.api.nvim_list_wins()) do if require('pi-ide.review_note').is_window(w) then
		return table.concat(vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(w),0,-1,false),' '):find('Regenerated hint',1,true)~=nil end end end)`), "true");
	assert.equal(env.requests.length, 3, "only the hint was regenerated");
	await env.runLua('vim.cmd("PiReview end")');
});

test("Pi: /ide-review and /ide-walk complete their subcommands; /ide-answer is gone", async () => {
	const { CodeReview } = await import("../code-review.ts");
	const registered = new Map();
	const pi = { registerTool() {}, registerCommand(name, spec) { registered.set(name, spec); }, on() {}, getActiveTools: () => [] };
	new CodeReview(pi, () => null, () => false);
	const review = registered.get("ide-review");
	assert.deepEqual(review.getArgumentCompletions("").map(i => i.value), ["explain", "prune", "end"]);
	assert.deepEqual(review.getArgumentCompletions("p").map(i => i.value), ["prune"]);
	assert.equal(review.getArgumentCompletions("main topic"), null, "BASE HEAD is free text");
	assert.ok(review.getArgumentCompletions("").every(i => i.description));
	const { readFile } = await import("node:fs/promises");
	const index = await readFile(new URL("../index.ts", import.meta.url), "utf8");
	assert.doesNotMatch(index, /registerCommand\("ide-answer"/);
	assert.match(index, /registerCommand\("ide-walk"[\s\S]*?value: "explain"[\s\S]*?value: "end"/);
});
