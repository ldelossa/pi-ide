import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { connectIde, plugin, setup } from "./helpers/environment.mjs";
import { decode } from "./helpers/contracts.mjs";
import { reviewRange } from "../review-range.ts";

const exec = promisify(execFile);
const options = { skip: !plugin, timeout: 60000 };

// A long file with distant edits, several commits, and a long message, so
// views, the tree and the details popup all have to scroll.
async function longHistory(cwd) {
	const git = (...args) => exec("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false",
		"-c", "user.name=Scroll Fixture", "-c", "user.email=scroll@example.invalid", ...args], { cwd });
	const steps = Array.from({ length: 600 }, (_, i) => `export function step${i + 1}(value) { return value + ${i + 1}; }`);
	await git("init", "-q", "-b", "main");
	await writeFile(join(cwd, "long.js"), steps.join("\n") + "\n");
	await git("add", "-A"); await git("commit", "-qm", "Add long fixture");
	await git("switch", "-qc", "topic");
	const next = [...steps];
	next[9] = "export function step10(value) { return clamp(value + 10); }";
	next[299] = "export function step300(value) {\n  return clamp(value + 300);\n}";
	next[589] = "export function step590(value) { return clamp(value + 590); }";
	await writeFile(join(cwd, "long.js"), next.join("\n") + "\n");
	const body = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1}: the clamp keeps every step within bounds.`).join("\n");
	await git("commit", "-qam", `Clamp values across the long module\n\n${body}\n\nReviewed-by: Grace Hopper <grace@example.com>`);
	for (let i = 1; i <= 24; i++) {
		next[400 + i] = `export function step${402 + i}(value) { return value + ${402 + i} + 0; }`;
		await writeFile(join(cwd, "long.js"), next.join("\n") + "\n");
		await git("commit", "-qam", `Small tweak number ${i}`);
	}
	await git("switch", "-q", "main");
}

async function session(t, lines = 50) {
	const env = await setup(t, plugin, undefined, { editorOnly: true });
	await longHistory(env.workspace);
	const range = await reviewRange(env.workspace, "main", "topic");
	await env.runLua(`vim.o.lines=${lines};vim.o.columns=160;vim.o.scrolloff=5`);
	const ide = await connectIde(t, env.lockDir);
	const call = async (action, revision, args = {}) => decode("codeReview", await ide.callTool("codeReview", { id: "scroll", action, revision, ...args }, 8000));
	await call("start", undefined, { range });
	const index = 1 + range.commits[0].hunks.findIndex(h => h.line >= 300 && h.line < 310);
	let pos = await call("jump", 0, { index });
	await call("note", pos.revision, { note: "Clamps the far step so later stages stay in bounds." });
	await env.runLua(`review=require('pi-ide.code_review');note=require('pi-ide.review_note');details=require('pi-ide.review_details')
		right=review.source_window(vim.api.nvim_get_current_win());vim.api.nvim_set_current_win(right)
		anchor=${range.commits[0].hunks[index - 1].line}
		function probe()
			local v=vim.api.nvim_win_call(right,vim.fn.winsaveview);local w
			for _,x in ipairs(vim.api.nvim_tabpage_list_wins(0)) do if note.is_window(x) then w=x end end
			local prefix=vim.api.nvim_win_text_height(right,{start_row=anchor-1,end_row=anchor-1,end_vcol=0}).all
			local o={top=v.topline,fill=v.topfill,edit=vim.fn.screenpos(right,anchor,1).row,prefix=prefix,reserved=note.height(),off=note.offscreen(),winrow=vim.fn.getwininfo(right)[1].winrow}
			if w then local c=vim.api.nvim_win_get_config(w);o.hidden=c.hide;o.top_row=vim.api.nvim_win_get_position(w)[1]+1 end
			return vim.json.encode(o)
		end`);
	// Keys go through Neovim's input queue, so WinScrolled/refresh run like real typing.
	const keys = async (key, count = 1) => {
		for (let i = 0; i < count; i++) {
			// No key: let pending events (WinScrolled refresh) run, then measure.
			if (key) await env.runLua(`vim.api.nvim_input(vim.keycode('${key}'))`);
			await env.remote("vim.wait(60)");
		}
		return JSON.parse(await env.remote("probe()"));
	};
	return { ...env, range, call, keys, index, probe: async () => JSON.parse(await env.remote("probe()")) };
}

test("Ctrl-e/Ctrl-y step smoothly across a far hint: no pull-back, no jump, hidden only while partly out of view", options, async t => {
	const e = await session(t);
	let state = await e.probe();
	assert.equal(state.off, false);
	const reserved = state.reserved;
	assert.ok(reserved >= 3);
	let previous = state.top * 100 - state.fill;
	for (let i = 0; i < 45; i++) {
		state = await e.keys("<C-e>");
		const position = state.top * 100 - state.fill;
		assert.ok(position > previous || (state.top === previous / 100), `Ctrl-e must never scroll back (step ${i}): ${JSON.stringify(state)}`);
		previous = position;
		assert.equal(state.reserved, reserved, "the reserved rows stay while scrolling");
		// The hint tops the virtual block before the anchor: hint rows, then removed lines.
		if (!state.off) assert.equal(state.top_row, state.edit - state.prefix, `while visible, the hint sits directly before the first edit: ${JSON.stringify(state)}`);
		else assert.equal(state.hidden, true);
	}
	assert.equal(state.off, true, "the hint eventually scrolls out of view");
	for (let i = 0; i < 45; i++) {
		state = await e.keys("<C-y>");
		const position = state.top * 100 - state.fill;
		assert.ok(position < previous || state.top === 1, `Ctrl-y must never scroll forward (step ${i}): ${JSON.stringify(state)}`);
		previous = position;
		if (!state.off) assert.equal(state.top_row, state.edit - state.prefix);
	}
	assert.equal(state.off, false, "the hint returns with its hunk");
	// Page scrolling past the hunk and back restores it in place.
	await e.keys("<C-d>", 2);
	state = await e.keys("<C-u>", 2);
	assert.ok(!state.off || state.edit === 0);
	await e.runLua(`vim.api.nvim_win_set_cursor(right,{anchor,0});vim.cmd('normal! zz')`);
	state = await e.keys(null);
	assert.equal(state.off, false); assert.equal(state.top_row, state.edit - state.prefix);
});

test("split layout keeps edits aligned with the parent while scrolling, including landing on the anchor", options, async t => {
	const e = await session(t);
	await e.runLua("vim.cmd('PiReview layout split');vim.api.nvim_set_current_win(right)");
	await e.remote("vim.wait(200)");
	await e.runLua(`parent=nil;for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do if w~=right and vim.wo[w].diff then parent=w end end
		-- Lines after the replaced hunk: current anchor+3 is parent anchor+1 (one line became three).
		function aligned() return vim.fn.screenpos(right,anchor+3,1).row==vim.fn.screenpos(parent,anchor+1,1).row end`);
	for (const [key, count] of [["<C-e>", 30], ["<C-y>", 30], ["<C-d>", 1], ["<C-u>", 1], ["<C-d>", 2], ["<C-u>", 2]]) {
		for (let i = 0; i < count; i++) {
			const state = await e.keys(key);
			assert.equal(await e.remote("aligned()"), "true", `${key} #${i + 1}: ${JSON.stringify(state)}`);
		}
	}
	// Ctrl-d that lands exactly on the anchor line needs the parent's partial padding too.
	await e.runLua(`vim.api.nvim_win_call(right,function() local v=vim.fn.winsaveview();v.topline=anchor;v.topfill=1;vim.fn.winrestview(v) end)`);
	await e.keys(null);
	assert.equal(await e.remote("aligned()"), "true");
});

test("a long details message scrolls when focused, and a tree taller than the window keeps the popup on screen", options, async t => {
	const e = await session(t, 22);
	await e.runLua(`tree=nil;for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do local i=require('pi-ide.owned_buffers').info(vim.api.nvim_win_get_buf(w)); if i and i.role=='tree' then tree=w end end
		vim.api.nvim_set_current_win(tree)
		function row_of(text) for i,l in ipairs(vim.api.nvim_buf_get_lines(0,0,-1,false)) do if l:find(text,1,true) then return i end end end
		function popup() for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do if details.is_window(w) then return w end end end`);
	// The last commit row lies below the visible tree.
	await e.runLua("vim.api.nvim_win_set_cursor(tree,{row_of('Small tweak number 24'),0});vim.cmd('normal d')");
	const last = JSON.parse(await e.remote(`(function() local w=popup();local c=vim.api.nvim_win_get_config(w)
		return vim.json.encode({row=c.row,height=c.height,lines=vim.o.lines,cursor=vim.fn.screenpos(tree,vim.api.nvim_win_get_cursor(tree)[1],1).row}) end)()`));
	assert.ok(last.cursor > 0, "the tree scrolled to show the commit row");
	assert.ok(last.row + last.height + 1 <= last.lines - 1, `popup fits on screen: ${JSON.stringify(last)}`);
	// The first commit has a 40-line message: capped height, scrolls once focused.
	await e.runLua("vim.cmd('normal q');vim.api.nvim_win_set_cursor(tree,{row_of('Clamp values across'),0});vim.cmd('normal d');vim.cmd('normal d')");
	const scrolled = JSON.parse(await e.remote(`(function() local w=popup();assert(vim.api.nvim_get_current_win()==w)
		local before=vim.fn.line('w0');vim.cmd('normal! '..vim.keycode('<C-d>'));local after=vim.fn.line('w0')
		return vim.json.encode({height=vim.api.nvim_win_get_height(w),total=vim.api.nvim_buf_line_count(vim.api.nvim_win_get_buf(w)),before=before,after=after,max=math.floor(vim.o.lines/2)}) end)()`));
	assert.ok(scrolled.height <= scrolled.max && scrolled.total > scrolled.height, JSON.stringify(scrolled));
	assert.ok(scrolled.after > scrolled.before, "Ctrl-d scrolls the focused message");
	await e.runLua("vim.cmd('normal q')");
	assert.equal(await e.remote("vim.api.nvim_get_current_win()==tree"), "true");
});
