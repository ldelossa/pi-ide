import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { connectIde, luaVal, plugin, setup } from "./helpers/environment.mjs";
import { decode } from "./helpers/contracts.mjs";

const options = { skip: !plugin, timeout: 20000 };
const inventory = `(function() local out={}; for _,b in ipairs(vim.api.nvim_list_bufs()) do local info=require('pi-ide.owned_buffers').info(b)
	if info then info.buf=b;info.name=vim.api.nvim_buf_get_name(b);info.type=vim.bo[b].buftype;info.listed=vim.bo[b].buflisted;info.filetype=vim.bo[b].filetype;out[#out+1]=info end end;return vim.json.encode(out) end)()`;

test("walkthrough private views have named roles and clean up on hide/reopen/end without touching source", options, async t => {
	const { workspace, runLua, remote } = await setup(t, plugin, undefined, { editorOnly: true });
	const path = join(workspace, "source.js"); await writeFile(path, "first source line\nsecond source line\n");
	await runLua(`vim.o.lines=40;vim.o.columns=120;vim.cmd.edit(${luaVal(path)});source=vim.api.nvim_get_current_buf()
		nav=require('pi-ide.navigation');nav.start({id='tour/a',title='Tour',show_notes=true,stops={{path=${luaVal(path)},line=1,note='A useful explanation.'}}},{id=1})`);
	let buffers = JSON.parse(await remote(inventory));
	assert.deepEqual(buffers.map(b => b.role).sort(), ["note", "stops"]);
	assert.ok(buffers.every(b => b.name.startsWith("pi-ide://walkthrough/tour%2Fa/") && !b.listed && b.type === "nofile"));
	assert.equal(buffers.find(b => b.role === "note").filetype, "markdown");
	await runLua("nav.dismiss()");
	assert.deepEqual(JSON.parse(await remote(inventory)), []);
	await runLua("assert(nav.peek())");
	buffers = JSON.parse(await remote(inventory));
	assert.equal(buffers.length, 2);
	await runLua("nav.move('end')");
	assert.deepEqual(JSON.parse(await remote(inventory)), []);
	assert.equal(await remote("vim.api.nvim_buf_get_name(source)"), path);
	assert.equal(await remote("vim.api.nvim_buf_get_lines(source,0,1,false)[1]"), "first source line");
});

test("status views are named and wipe their ownership on close", options, async t => {
	const { runLua, remote } = await setup(t, plugin, undefined, { editorOnly: true });
	await runLua("require('pi-ide').status(); status=vim.api.nvim_get_current_win()");
	const buffers = JSON.parse(await remote(inventory));
	assert.equal(buffers.length, 1);
	assert.equal(buffers[0].kind, "status");
	assert.equal(buffers[0].label, "Pi IDE status");
	assert.match(buffers[0].name, /^pi-ide:\/\/status\/[^/]+\/status$/);
	await runLua("vim.api.nvim_win_close(status,true)");
	assert.deepEqual(JSON.parse(await remote(inventory)), []);
});

test("named proposal snapshots preserve acwrite acceptance, manual drafts and the real original", options, async t => {
	const { workspace, lockDir, runLua, remote } = await setup(t, plugin, undefined, { editorOnly: true });
	const path = join(workspace, "source.js");await writeFile(path,"original\n");
	const ide = await connectIde(t, lockDir);
	await runLua(`vim.cmd.edit(${luaVal(path)});source=vim.api.nvim_get_current_buf()
		diff=require('pi-ide.diff');diff.open({tab_name='draft/id',old_file_path=${luaVal(path)},new_file_path=${luaVal(path)},old_file_contents='original\\n',new_file_contents='proposed\\n'},'test',function(status,text) saved_status=status;saved_text=text end,true)
		proposed=vim.api.nvim_get_current_buf();vim.api.nvim_buf_set_lines(proposed,0,-1,false,{'manual draft'})`);
	const buffers = JSON.parse(await remote(inventory));
	assert.deepEqual(buffers.map(b => b.role).sort(), ["original", "proposed"]);
	assert.ok(buffers.every(b => b.name.startsWith("pi-ide://edit/draft%2Fid/") && !b.listed && b.filetype === "javascript"));
	assert.equal(buffers.find(b => b.role === "proposed").type, "acwrite");
	assert.equal(await remote("vim.api.nvim_buf_get_name(source)"), path);
	assert.match(await remote("vim.wo.winbar"), /Proposed/);
	assert.equal(JSON.parse(await remote("vim.json.encode(select(2,diff.get_draft('draft/id','test')))")), "manual draft\n");
	await runLua("for _,b in ipairs(vim.api.nvim_list_bufs()) do if require('pi-ide.owned_buffers').is_owned(b) then vim.bo[b].buflisted=true end end");
	const tabs = JSON.parse((await ide.callTool("getOpenEditorTabs", {}, 2000)).content[0].text);
	assert.equal(tabs.length, 0, "Even listed private drafts are not ordinary editor files");
	const ordinary = decode("readEditorBuffer", await ide.callTool("readEditorBuffer", { path }, 2000));
	assert.equal(ordinary.text, "original\n");
	await runLua("vim.cmd.write();assert(vim.wait(1000,function() return not vim.api.nvim_buf_is_valid(proposed) end))");
	assert.equal(await remote("saved_status"), "FILE_SAVED");
	assert.equal(JSON.parse(await remote("vim.json.encode(saved_text)")), "manual draft\n");
	assert.equal(await readFile(path,"utf8"), "original\n", "Accepting returns text; the client still owns the disk write");
	assert.deepEqual(JSON.parse(await remote(inventory)), []);
	assert.equal(await remote("vim.api.nvim_buf_is_valid(source)"), "true");
});

test("named private views cannot leak into ordinary file context or lookup", options, async t => {
	const { workspace, lockDir, runLua, remote } = await setup(t, plugin, undefined, { editorOnly: true });
	const path = join(workspace,"source.js");await writeFile(path,"real source\n");
	const ide = await connectIde(t,lockDir);let latest;
	ide.onNotification=(name,value)=>{if(name==='selection_changed') latest=value;};
	await runLua(`vim.cmd.edit(${luaVal(path)});source=vim.api.nvim_get_current_buf();require('pi-ide.selection').update()`);
	await ide.callTool("readEditorBuffer",{path},2000);
	assert.equal(latest.filePath,path);
	await runLua(`owned=require('pi-ide.owned_buffers');pool=owned.new('status','context');buf=pool:ensure('status');owned.set_lines(buf,{'private information'})
		vim.api.nvim_set_current_buf(buf);vim.bo[buf].buflisted=true;require('pi-ide.selection').update()`);
	await ide.callTool("readEditorBuffer",{path},2000);
	assert.equal(latest.cleared,true);
	assert.equal(JSON.parse((await ide.callTool("getOpenEditorTabs",{},2000)).content[0].text).length,0);
	await runLua("vim.bo[buf].buftype='';assert(require('pi-ide.navigation').find_buffer(vim.api.nvim_buf_get_name(buf))==nil);vim.bo[buf].buftype='nofile';pool:close()");
	await runLua(`drafts=owned.new('edit','context');draft=drafts:ensure('original',{path=${luaVal(path)},logical_path=${luaVal(path)}})
		vim.api.nvim_set_current_buf(draft);require('pi-ide.selection').update()`);
	await ide.callTool("readEditorBuffer",{path},2000);
	assert.equal(latest.filePath,path,"Intentional proposal/original logical source context is preserved");
	assert.ok(!latest.filePath.startsWith('pi-ide://'));
});
