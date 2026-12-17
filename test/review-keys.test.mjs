import assert from "node:assert/strict";
import { test } from "node:test";
import { connectIde, plugin, setup } from "./helpers/environment.mjs";
import { decode } from "./helpers/contracts.mjs";
import { reviewHistory } from "./helpers/review-history.mjs";
import { reviewRange } from "../review-range.ts";

const options = { skip: !plugin, timeout: 30000 };

async function session(t, keys) {
	const env = await setup(t, plugin, undefined, { editorOnly: true });
	await reviewHistory(env.workspace);
	const range = await reviewRange(env.workspace, "main", "topic");
	await env.runLua(`vim.o.lines=60;vim.o.columns=200;require('pi-ide').config=vim.tbl_extend('force',require('pi-ide').config or {},{review={keys=${keys}}})`);
	const ide = await connectIde(t, env.lockDir);
	const call = async (action, revision, args = {}) => decode("codeReview", await ide.callTool("codeReview", { id: "keys", action, revision, ...args }, 5000));
	await call("start", undefined, { range });
	await env.runLua(`review=require('pi-ide.code_review');tree=vim.api.nvim_get_current_buf()
		function feed(k) vim.api.nvim_feedkeys(vim.keycode(k),'mx',false) end
		function popup() for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do local i=require('pi-ide.owned_buffers').info(vim.api.nvim_win_get_buf(w))
			if i and i.role=='details' then return w end end end`);
	return { ...env, call };
}

const popupLines = env => env.remote("(function() local w=popup();return w and table.concat(vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(w),0,-1,false),'\\n') or '' end)()");

test("configured keys replace defaults, false disables a key, and ? lists exactly the active keys", options, async t => {
	const e = await session(t, "{ next = 'J', back = { 'K', '[h' }, mark = false, help = 'g?' }");
	await e.runLua("vim.api.nvim_set_current_win(vim.fn.bufwinid(tree));vim.api.nvim_win_set_cursor(0,{1,0})");
	assert.equal(await e.remote("vim.fn.maparg(']h','n',false,true).buffer or 0"), "0", "the default next key is gone");
	assert.equal(await e.remote("vim.fn.maparg('m','n',false,true).buffer or 0"), "0", "mark is disabled");
	await e.runLua("feed('J')");
	let pos = await e.call("status");
	assert.equal(pos.overview, false); assert.equal(pos.index, 1);
	await e.runLua("feed('J')");
	assert.equal((await e.call("status")).index, 2);
	await e.runLua("vim.api.nvim_set_current_win(vim.fn.bufwinid(tree));feed('[h')");
	assert.equal((await e.call("status")).index, 1, "a list of keys binds each");
	await e.runLua("vim.api.nvim_set_current_win(vim.fn.bufwinid(tree));feed('g?')");
	const help = await popupLines(e);
	assert.match(help, /^J\s+Next hunk$/m);
	assert.match(help, /^K \[h\s+Previous hunk$/m);
	assert.match(help, /^d\s+Commit details/m);
	assert.match(help, /^g\?\s+Show these keys$/m);
	assert.doesNotMatch(help, /Toggle reviewed/, "disabled keys are not listed");
	assert.doesNotMatch(help, /Next drawer pane/, "drawer keys are not listed in the tree");
	// Pressing the help key again focuses the popup; q closes it.
	await e.runLua("feed('g?')");
	assert.equal(await e.remote("vim.api.nvim_get_current_win()==popup()"), "true");
	await e.runLua("feed('q')");
	assert.equal(await e.remote("popup()==nil"), "true");
});

test("? works in drawers, and :PiReview help in the source lists the source keys", options, async t => {
	const e = await session(t, "{ source = { help = '<LocalLeader>h' } }");
	let pos = await e.call("jump", 0, { index: 1 });
	await e.runLua("vim.cmd('PiReview layout stacked')");
	await e.runLua(`for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do local i=require('pi-ide.owned_buffers').info(vim.api.nvim_win_get_buf(w))
		if i and i.role=='files' then vim.api.nvim_set_current_win(w) end end;feed('?')`);
	let help = await popupLines(e);
	assert.match(help, /^h\s+Previous drawer pane$/m);
	assert.match(help, /^l\s+Next drawer pane$/m);
	assert.match(help, /^d\s+Commit details/m, "d works on file rows too");
	await e.runLua("feed('q');vim.api.nvim_set_current_win(review.source_window(vim.api.nvim_get_current_win()));vim.cmd('PiReview help')");
	help = await popupLines(e);
	assert.match(help, /^<LocalLeader>h\s+Show review keys$/m);
	assert.match(help, /^<LocalLeader>rn\s+Show or hide navigation$/m);
	await e.runLua("vim.cmd('PiReview end')");
});

test("d on a file or hunk row shows the details of the commit it belongs to, in the tree and in drawers", options, async t => {
	const e = await session(t, "{}");
	await e.call("jump", 0, { index: 4 });
	const details = async (find) => JSON.parse(await e.remote(`(function() ${find}
		vim.api.nvim_feedkeys('d','mx',false)
		local w=popup();if not w then return 'null' end
		return vim.json.encode({title=vim.wo[w].winbar,body=table.concat(vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(w),0,-1,false),'\\n')}) end)()`));
	const row = text => `local t=vim.fn.bufwinid(tree);vim.api.nvim_set_current_win(t)
		for i,l in ipairs(vim.api.nvim_buf_get_lines(tree,0,-1,false)) do if l:find('${text}',1,true) then vim.api.nvim_win_set_cursor(t,{i,0});break end end`;
	for (const text of ["M search.js", "L16"]) {
		const d = await details(row(text));
		assert.ok(d, `details for ${text}`);
		assert.match(d.title, /Commit 2\/3/);
		assert.match(d.body, /Cancel superseded requests|superseded/i);
		await e.runLua("feed('q')");
	}
	await e.runLua("vim.cmd('PiReview layout stacked')");
	for (const role of ["files", "hunks"]) {
		const d = await details(`for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do local i=require('pi-ide.owned_buffers').info(vim.api.nvim_win_get_buf(w))
			if i and i.role=='${role}' then vim.api.nvim_set_current_win(w) end end`);
		assert.ok(d, `details from the ${role} drawer`);
		assert.match(d.title, /Commit 2\/3/);
		await e.runLua("feed('q')");
	}
	await e.runLua("vim.cmd('PiReview end')");
});
