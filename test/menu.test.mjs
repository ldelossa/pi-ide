import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setup, plugin, connectIde } from "./helpers/environment.mjs";
import { reviewHistory } from "./helpers/review-history.mjs";
import { decode } from "./helpers/contracts.mjs";
import { reviewRange } from "../review-range.ts";

const options = { skip: !plugin, timeout: 20000 };

async function selector(t) {
	const env = await setup(t, plugin, undefined, { editorOnly: true });
	await writeFile(join(env.workspace, "source.js"), "source text\nsecond source line\n");
	await env.runLua(`vim.cmd.edit('source.js'); source=vim.api.nvim_get_current_win()
		original='n-v-c:block,i:ver25-Cursor'; vim.o.guicursor=original
		menu=require('pi-ide.menu'); buf=vim.api.nvim_create_buf(false,true)
		vim.api.nvim_buf_set_lines(buf,0,-1,false,{'Heading','First choice','separator','Second choice'})
		vim.bo[buf].modifiable=false
		picker=vim.api.nvim_open_win(buf,true,{split='right'})
		vim.wo[picker].cursorline=false; vim.wo[picker].cursorlineopt='number'; vim.wo[picker].cursorcolumn=true
		vim.wo[picker].wrap=true;vim.wo[picker].number=true;vim.wo[picker].relativenumber=true
		vim.wo[picker].signcolumn='yes:2';vim.wo[picker].foldcolumn='2';vim.wo[picker].statuscolumn='user';vim.wo[picker].spell=true
		menu.attach(picker,{selectable=function(row) return row==2 or row==4 end})`);
	return env;
}

test("plugin menu positions are rows, skip headings and use full-row CursorLine", options, async t => {
	const { runLua, remote } = await selector(t);
	assert.equal(await remote("vim.json.encode(vim.api.nvim_win_get_cursor(picker))"), "[2,0]");
	assert.equal(await remote("vim.wo[picker].cursorline and vim.wo[picker].cursorlineopt=='line' and not vim.wo[picker].cursorcolumn"), "true");
	assert.equal(await remote("not vim.wo[picker].wrap and not vim.wo[picker].number and vim.wo[picker].signcolumn=='no' and vim.wo[picker].statuscolumn=='' and vim.fn.getwininfo(picker)[1].textoff==0"),'true');
	await runLua("vim.api.nvim_feedkeys('llll$j','xt',false)");
	assert.equal(await remote("vim.json.encode(vim.api.nvim_win_get_cursor(picker))"), "[4,0]");
	await runLua("vim.api.nvim_feedkeys('k','xt',false)");
	assert.equal(await remote("vim.json.encode(vim.api.nvim_win_get_cursor(picker))"), "[2,0]");
	await runLua("vim.api.nvim_win_set_cursor(picker,{4,8}); vim.api.nvim_exec_autocmds('CursorMoved',{})");
	assert.equal(await remote("vim.json.encode(vim.api.nvim_win_get_cursor(picker))"), "[4,0]");
	await runLua("vim.api.nvim_feedkeys('v','xt',false)");
	assert.equal(await remote("vim.api.nvim_get_mode().mode"), "n");
});

test("menu mouse clicks and drags select whole rows without entering visual mode", options, async t => {
	const { runLua, remote } = await selector(t);
	await runLua(`vim.o.mouse='a'; vim.cmd('redraw')
		local p=vim.fn.screenpos(picker,2,7)
		vim.api.nvim_input_mouse('left','press','',0,p.row-1,p.col-1)`);
	assert.equal(await remote("vim.json.encode(vim.api.nvim_win_get_cursor(picker))"), "[2,0]");
	await runLua(`local p=vim.fn.screenpos(picker,4,9)
		vim.api.nvim_input_mouse('left','drag','',0,p.row-1,p.col-1)`);
	assert.equal(await remote("vim.json.encode(vim.api.nvim_win_get_cursor(picker))"), "[4,0]");
	assert.equal(await remote("vim.api.nvim_get_mode().mode"), "n");
	await runLua(`local p=vim.fn.screenpos(picker,4,9)
		vim.api.nvim_input_mouse('left','release','',0,p.row-1,p.col-1)`);
	assert.match(await remote("vim.o.guicursor"), /PiIdeMenuCursor/);
});

test("clicking another window from a selector focuses it at the clicked position", options, async t => {
	const { runLua, remote } = await selector(t);
	assert.equal(await remote("vim.api.nvim_get_current_win()==picker"), "true");
	await runLua(`vim.o.mouse='a'; vim.cmd('redraw')
		local p=vim.fn.screenpos(source,2,5)
		vim.api.nvim_input_mouse('left','press','',0,p.row-1,p.col-1)
		vim.api.nvim_input_mouse('left','release','',0,p.row-1,p.col-1)`);
	await remote("vim.wait(100)");
	assert.equal(await remote("vim.api.nvim_get_current_win()==source"), "true", "the click reaches the source window");
	assert.equal(await remote("vim.json.encode(vim.api.nvim_win_get_cursor(source))"), "[2,4]");
	assert.equal(await remote("vim.api.nvim_get_mode().mode"), "n");
});

test("menu cursor hiding is focus-scoped and restores exact user options", options, async t => {
	const { runLua, remote } = await selector(t);
	assert.match(await remote("vim.o.guicursor"), /PiIdeMenuCursor/);
	assert.equal(await remote("vim.api.nvim_get_hl(0,{name='PiIdeMenuCursor',link=false}).blend"), "100");
	await runLua("vim.api.nvim_set_current_win(source)");
	assert.equal(await remote("vim.o.guicursor==original"), "true");
	await runLua("vim.api.nvim_win_set_cursor(source,{1,5})");
	assert.equal(await remote("vim.json.encode(vim.api.nvim_win_get_cursor(source))"), "[1,5]");
	await runLua("vim.api.nvim_set_current_win(picker); menu.detach(picker)");
	assert.equal(await remote("vim.o.guicursor==original"), "true");
	assert.equal(await remote("not vim.wo[picker].cursorline and vim.wo[picker].cursorlineopt=='number' and vim.wo[picker].cursorcolumn"), "true");
	assert.equal(await remote("vim.wo[picker].wrap and vim.wo[picker].number and vim.wo[picker].relativenumber and vim.wo[picker].signcolumn=='yes:2' and vim.wo[picker].foldcolumn=='2' and vim.wo[picker].statuscolumn=='user' and vim.wo[picker].spell"),'true');
});

test("command input stays visible and independent cursor option changes survive menus", options, async t => {
	const { runLua, remote } = await selector(t);
	await runLua("changed='n-v-c:hor30,i:ver15'; vim.o.guicursor=changed");
	assert.match(await remote("vim.o.guicursor"), /PiIdeMenuCursor/);
	await runLua("vim.opt.guicursor:append('a:blinkon0'); changed=changed..',a:blinkon0'");
	await runLua("vim.api.nvim_input(':')");
	assert.equal(await remote("vim.api.nvim_get_mode().mode"), "c");
	assert.equal(await remote("vim.o.guicursor==changed"), "true");
	await runLua("vim.api.nvim_input(vim.keycode('<Esc>'))");
	assert.match(await remote("vim.o.guicursor"), /PiIdeMenuCursor/);
	await runLua("vim.api.nvim_set_current_win(source)");
	assert.equal(await remote("vim.o.guicursor==changed"), "true");
	await runLua("vim.o.guicursor=''; vim.api.nvim_set_current_win(picker); menu.detach(picker)");
	assert.equal(await remote("vim.o.guicursor"), "");
});

test("review selectors preserve actions, source/note cursors and position across layouts", options, async t => {
	const { workspace, lockDir, runLua, remote } = await setup(t, plugin, undefined, { editorOnly: true });
	await reviewHistory(workspace);
	const range = await reviewRange(workspace, "main", "topic");
	const ide = await connectIde(t, lockDir);
	const call = async (action, revision, args) => decode("codeReview", await ide.callTool("codeReview", { id: "menus", action, revision, ...args }, 5000));
	await runLua("vim.o.lines=70; vim.o.columns=180; original=vim.o.guicursor; menu=require('pi-ide.menu')");
	await call("start", undefined, { range });
	assert.equal(await remote("menu.is_menu(vim.api.nvim_get_current_win())"), "true");
	await runLua("vim.api.nvim_feedkeys('lll$j','xt',false)");
	assert.equal(await remote("vim.api.nvim_win_get_cursor(0)[2]"), "0");
	assert.equal((await call("status")).revision, 0);
	const pos = await call("jump", 0, { index: 4 });
	await call("note", 1, { note: "This hunk cancels superseded work." });
	await runLua(`source=require('pi-ide.code_review').source_window(vim.api.nvim_get_current_win())
		vim.api.nvim_set_current_win(source); vim.api.nvim_win_set_cursor(source,{16,3})`);
	assert.equal(await remote("vim.o.guicursor==original and not menu.is_menu(source)"), "true");
	for (const name of ["inline", "stacked", "split"]) {
		await runLua(`vim.cmd('PiReview layout ${name}')
			for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do if menu.is_menu(w) then
				vim.api.nvim_set_current_win(w); vim.api.nvim_feedkeys('lll$','xt',false)
				assert(vim.api.nvim_win_get_cursor(w)[2]==0)
				assert(vim.wo[w].cursorline and vim.wo[w].cursorlineopt=='line')
				assert(vim.o.guicursor:find('PiIdeMenuCursor',1,true))
			end end
			local note=require('pi-ide.review_note'); note.focus(); pane=vim.api.nvim_get_current_win()
			assert(note.is_window(pane) and not menu.is_menu(pane)); assert(vim.o.guicursor==original)
			vim.api.nvim_win_set_cursor(pane,{1,5}); assert(vim.api.nvim_win_get_cursor(pane)[2]==5)
			vim.api.nvim_set_current_win(source); assert(vim.o.guicursor==original)`);
		assert.deepEqual(await call("status"), pos);
	}
	await runLua(`vim.cmd('PiReview layout split')
		for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do if menu.is_menu(w) and (not first or vim.api.nvim_win_get_position(w)[2]<vim.api.nvim_win_get_position(first)[2]) then first=w end end
		vim.api.nvim_set_current_win(first); vim.api.nvim_feedkeys('l','xt',false)
		assert(vim.api.nvim_get_current_win()~=first); vim.api.nvim_feedkeys('h','xt',false)
		assert(vim.api.nvim_get_current_win()==first)`);
	await call("end", 1);
	assert.equal(await remote("vim.o.guicursor==original"), "true");
});

test("menu teardown, direct close, buffer replacement and theme changes do not leak cursor state", options, async t => {
	const { runLua, remote } = await selector(t);
	await runLua("vim.api.nvim_set_hl(0,'PiIdeMenuCursor',{}); vim.api.nvim_exec_autocmds('ColorScheme',{})");
	assert.equal(await remote("vim.api.nvim_get_hl(0,{name='PiIdeMenuCursor',link=false}).blend"), "100");
	await runLua("vim.api.nvim_win_set_buf(picker,vim.api.nvim_create_buf(false,true))");
	assert.equal(await remote("vim.o.guicursor==original and not menu.is_menu(picker)"), "true");
	assert.equal(await remote("not vim.wo[picker].cursorline and vim.wo[picker].cursorlineopt=='number'"), "true");
	await runLua("vim.api.nvim_win_set_buf(picker,buf); menu.attach(picker); vim.api.nvim_win_close(picker,true)");
	assert.equal(await remote("vim.o.guicursor==original"), "true");
	await runLua("menu.attach(source); vim.api.nvim_exec_autocmds('VimLeavePre',{})");
	assert.equal(await remote("vim.o.guicursor==original and not menu.is_menu(source)"), "true");
});
