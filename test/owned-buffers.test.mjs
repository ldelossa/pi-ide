import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { plugin, setup } from "./helpers/environment.mjs";

const options = { skip: !plugin, timeout: 20000 };

test("owned buffers are lazy, named, private and component-encoded with readable role metadata", options, async t => {
	const { runLua, remote } = await setup(t, plugin, undefined, { editorOnly: true });
	await runLua(`owned=require('pi-ide.owned_buffers'); pool=owned.new('review','id/../% 日本語')
		assert(#pool:all()==0)
		buf,fresh=pool:ensure('parent',{revision='abc123',path='src/../変更 file.js',label='Parent · 変更 file.js',readonly=true})
		owned.set_lines(buf,{'pinned source'})`);
	const state = JSON.parse(await remote(`vim.json.encode({name=vim.api.nvim_buf_get_name(buf),info=owned.info(buf),fresh=fresh,
		count=#pool:all(),listed=vim.bo[buf].buflisted,type=vim.bo[buf].buftype,modifiable=vim.bo[buf].modifiable,
		modified=vim.bo[buf].modified,swap=vim.bo[buf].swapfile,undo=vim.bo[buf].undofile})`));
	assert.equal(state.fresh, true);
	assert.equal(state.count, 1);
	assert.match(state.name, /^pi-ide:\/\/review\/id%2F\.\.%2F%25%20/);
	assert.match(state.name, /\/parent\/abc123\/src\/%2E%2E\//);
	assert.ok(state.name.endsWith('%E5%A4%89%E6%9B%B4%20file.js'));
	assert.equal(state.info.role, "parent");
	assert.equal(state.info.label, "Parent · 変更 file.js");
	assert.equal(state.type, "nofile");
	assert.ok(!state.listed && !state.modifiable && !state.modified && !state.swap && !state.undo);
	assert.equal(await remote("vim.bo[buf].readonly"), "true", "Programmatic UI writes restore immutable snapshot flags");
	assert.doesNotMatch(await remote("vim.api.nvim_exec2('messages',{output=true}).output"), /W10/);
	await runLua("same,created=pool:ensure('parent'); assert(same==buf and not created); pool:close(); pool:close()");
	assert.equal(await remote("vim.api.nvim_buf_is_valid(buf)"), "false");
});

test("scope/name collisions never share or delete another buffer", options, async t => {
	const { runLua, remote } = await setup(t, plugin, undefined, { editorOnly: true });
	await runLua(`owned=require('pi-ide.owned_buffers'); pool=owned.new('review','collision')
		assert(not pcall(owned.new,'review','collision'))
		user=vim.api.nvim_create_buf(true,false); vim.api.nvim_buf_set_name(user,'pi-ide://review/collision/tree')
		before=#vim.api.nvim_list_bufs(); assert(not pcall(pool.ensure,pool,'tree'))
		assert(#vim.api.nvim_list_bufs()==before); assert(not owned.is_owned(user) and owned.is_virtual(user))
		pool:close(); assert(vim.api.nvim_buf_is_valid(user))
		local replacement=owned.new('review','collision'); replacement:close()`);
	assert.equal(await remote("vim.api.nvim_buf_get_name(user)"), "pi-ide://review/collision/tree");
});

test("cleanup preserves real source buffers and explicitly repurposed user buffers", options, async t => {
	const { workspace, runLua, remote } = await setup(t, plugin, undefined, { editorOnly: true });
	await writeFile(join(workspace, "source.js"), "real source\n");
	await runLua(`vim.cmd.edit('source.js'); source=vim.api.nvim_get_current_buf()
		owned=require('pi-ide.owned_buffers'); pool=owned.new('review','preserve')
		assert(not pcall(pool.adopt,pool,'overview',source))
		private=pool:ensure('tree'); owned.set_lines(private,{'temporary'})
		promoted=pool:ensure('hint'); vim.api.nvim_buf_set_name(promoted,'user-note.txt')
		vim.bo[promoted].buftype=''; vim.bo[promoted].modifiable=true
		vim.api.nvim_buf_set_lines(promoted,0,-1,false,{'keep my text'}); pool:close()`);
	assert.equal(await remote("vim.api.nvim_buf_is_valid(private)"), "false");
	assert.equal(await remote("vim.api.nvim_buf_is_valid(source) and vim.api.nvim_buf_is_valid(promoted)"), "true");
	assert.equal(await remote("vim.api.nvim_buf_get_lines(promoted,0,1,false)[1]"), "keep my text");
	assert.equal(await remote("owned.is_owned(promoted) or owned.is_owned(source)"), "false");
	assert.equal(await remote("vim.api.nvim_buf_get_lines(source,0,1,false)[1]"), "real source");
});

test("external wipes release registry entries and auto-closing scopes can be reused safely", options, async t => {
	const { runLua, remote } = await setup(t, plugin, undefined, { editorOnly: true });
	await runLua(`owned=require('pi-ide.owned_buffers'); pool=owned.new('walkthrough','replace')
		first=pool:ensure('note'); vim.api.nvim_buf_delete(first,{force=true})
		assert(pool:get('note')==nil and #pool:all()==0 and not owned.is_owned(first))
		second=pool:ensure('note'); assert(second~=first); pool:close()
		status=owned.new('status','one',{auto_close=true}); buf=status:ensure('status',{bufhidden='wipe'})
		vim.api.nvim_buf_delete(buf,{force=true}); assert(status.closed)
		assert(not pcall(status.ensure,status,'status'))
		replacement=owned.new('status','one',{auto_close=true}); replacement:close()`);
	assert.equal(await remote("vim.api.nvim_buf_is_valid(second)"), "false");
});

test("virtual code syntax is applied in its own window and never changes source-window FileType options", options, async t => {
	const { workspace, runLua, remote } = await setup(t, plugin, undefined, { editorOnly: true });
	await writeFile(join(workspace, "source.js"), "real source\n");
	await runLua(`vim.cmd.edit('source.js'); source=vim.api.nvim_get_current_win(); vim.wo[source].foldmethod='indent'
		owned=require('pi-ide.owned_buffers'); pool=owned.new('review','syntax')
		buf=pool:ensure('parent',{path='source.js',readonly=true}); assert(vim.bo[buf].filetype=='')
		owned.set_lines(buf,{'const original = true;'})
		vim.api.nvim_create_autocmd('FileType',{pattern='javascript',callback=function()
			hook_window=vim.api.nvim_get_current_win(); vim.wo.foldmethod='marker'
		end})
		parent=vim.api.nvim_open_win(buf,false,{win=source,split='left'})
		owned.syntax(parent,'source.js')`);
	assert.equal(await remote("hook_window==parent and vim.api.nvim_get_current_win()==source"), "true");
	assert.equal(await remote("vim.wo[source].foldmethod"), "indent");
	assert.equal(await remote("vim.wo[parent].foldmethod"), "marker");
	assert.equal(await remote("vim.bo[buf].filetype"), "javascript");
	assert.equal(await remote("vim.bo[buf].buftype"), "nofile");
});
