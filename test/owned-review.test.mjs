import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { connectIde, luaVal, plugin, setup } from "./helpers/environment.mjs";
import { decode } from "./helpers/contracts.mjs";
import { reviewHistory } from "./helpers/review-history.mjs";
import { reviewRange } from "../review-range.ts";

const options = { skip: !plugin, timeout: 25000 };
const inventory = `(function() local out={}; for _,b in ipairs(vim.api.nvim_list_bufs()) do local info=require('pi-ide.owned_buffers').info(b)
 if info then info.buf=b;info.name=vim.api.nvim_buf_get_name(b);info.type=vim.bo[b].buftype;info.ft=vim.bo[b].filetype;info.modifiable=vim.bo[b].modifiable;info.listed=vim.bo[b].buflisted;out[#out+1]=info end end;return vim.json.encode(out) end)()`;

async function fixture(t) {
	const env = await setup(t, plugin, undefined, { editorOnly: true });
	const { git } = await reviewHistory(env.workspace);
	const range = await reviewRange(env.workspace, "main", "topic");
	await env.runLua("vim.o.lines=70;vim.o.columns=180;vim.cmd.edit('search.js');source=vim.api.nvim_get_current_buf()");
	const ide = await connectIde(t, env.lockDir);
	const call = async (action, revision, args = {}, id = "lazy/view") => decode("codeReview", await ide.callTool("codeReview", { id, action, revision, ...args }, 5000));
	return { ...env, git, range, ide, call, buffers: async () => JSON.parse(await env.remote(inventory)) };
}

test("review buffers are lazy and role-named while real source identity and parent syntax remain correct", options, async t => {
	const env = await fixture(t), { call, range, runLua, remote } = env;
	let latest;env.ide.onNotification=(name,value)=>{if(name==='selection_changed')latest=value;};
	await runLua("require('pi-ide.selection').update()");
	await call("start", undefined, { range });
	let buffers = await env.buffers();
	assert.deepEqual(buffers.map(b => b.role).sort(), ["overview", "tree"]);
	assert.ok(buffers.every(b => b.name.startsWith("pi-ide://review/lazy%2Fview/") && !b.listed && b.type === "nofile"));
	await runLua("require('pi-ide.selection').update()");
	await env.ide.callTool("readEditorBuffer", { path: join(env.workspace,"search.js") }, 2000);
	assert.equal(latest.cleared,true,"Named overview/menu buffers are not fake source files");
	await call("jump",0,{index:4});await call("note",1,{note:"Cancels superseded work."});
	buffers = await env.buffers();
	assert.deepEqual(buffers.map(b=>b.role).sort(),["hint","overview","tree"]);
	assert.equal(buffers.find(b=>b.role==='hint').ft,'markdown');
	await runLua("vim.cmd('PiReview layout split')");
	buffers=await env.buffers();
	assert.deepEqual(buffers.map(b=>b.role).sort(),["commits","files","hint","hunks","overview","parent","tree"]);
	const parent=buffers.find(b=>b.role==='parent');
	assert.equal(parent.ft,'javascript');assert.equal(parent.modifiable,false);
	assert.ok(parent.name.endsWith('/parent/'+range.commits[1].parent+'/search.js'));
	await runLua(`for _,b in ipairs(vim.api.nvim_list_bufs()) do if require('pi-ide.owned_buffers').is_owned(b) then vim.bo[b].buflisted=true end end
		for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do if vim.api.nvim_win_get_buf(w)==${parent.buf} then vim.api.nvim_set_current_win(w) end end
		require('pi-ide.selection').update()`);
	await env.ide.callTool('readEditorBuffer',{path:join(env.workspace,'search.js')},2000);
	assert.equal(latest.filePath,join(env.workspace,'search.js'));
	const tabs=JSON.parse((await env.ide.callTool('getOpenEditorTabs',{},2000)).content[0].text);
	assert.equal(tabs.length,1);assert.ok(tabs.every(tab=>tab.uri.startsWith('file://')&&tab.uri.endsWith('/search.js')));
	await call('jump',1,{index:5});
	buffers=await env.buffers();const transport=buffers.find(b=>b.role==='parent');
	assert.equal(transport.buf,parent.buf,'A used parent role is reused, not duplicated');
	assert.ok(transport.name.endsWith('/transport.js'));assert.equal(transport.ft,'javascript');
	await call('jump',2,{index:6});
	buffers=await env.buffers();const deleted=buffers.find(b=>b.role==='deleted');
	assert.equal(deleted.ft,'diff');assert.ok(deleted.name.endsWith('/manual%20test.txt'));
	await call('end',3);
	assert.deepEqual(await env.buffers(),[]);
	assert.equal(await remote('vim.api.nvim_buf_get_name(source)'),join(env.workspace,'search.js'));
	assert.equal(await remote('vim.bo[source].buflisted'),'true');
	assert.equal(await env.git('branch','--show-current'),'main');
});

test("lazily created drawer controls and shared hint ownership survive layouts and hide/reopen", options, async t => {
	const env=await fixture(t);await env.call('start',undefined,{range:env.range});
	const pos=await env.call('jump',0,{index:4});await env.call('note',1,{note:'A cached contextual hint.'});
	await env.runLua(`vim.cmd('PiReview layout stacked');owned=require('pi-ide.owned_buffers')
		for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do local info=owned.info(vim.api.nvim_win_get_buf(w));if info and info.role=='commits' then first=w end end
		vim.api.nvim_set_current_win(first);vim.api.nvim_feedkeys('l','xt',false)
		assert(owned.info(vim.api.nvim_get_current_buf()).role=='files');vim.api.nvim_feedkeys('h','xt',false)
		assert(vim.api.nvim_get_current_win()==first);vim.api.nvim_feedkeys('1','xt',false)
		vim.cmd('PiReview note');assert(require('pi-ide.review_note').height()==0)`);
	assert.ok(!(await env.buffers()).some(b=>b.role==='hint'));
	await env.runLua("vim.cmd('PiReview note');assert(require('pi-ide.review_note').height()>0)");
	assert.equal((await env.buffers()).filter(b=>b.role==='hint').length,1);
	assert.deepEqual(await env.call('status'),pos);
	await env.call('end',1);assert.deepEqual(await env.buffers(),[]);
});

test("disconnect and failed startup leave no owned buffers, orphaned tabs or claimed user buffers", options, async t => {
	const env=await fixture(t);await env.call('start',undefined,{range:env.range});
	env.ide.close();
	assert.equal(await env.remote("vim.wait(1500,function() return not require('pi-ide.code_review').active() end)"),'true');
	assert.deepEqual(await env.buffers(),[]);
	const ide=await connectIde(t,env.lockDir);
	await env.runLua("user=vim.api.nvim_create_buf(true,false);vim.api.nvim_buf_set_name(user,'pi-ide://review/collision/overview')");
	await assert.rejects(ide.callTool('codeReview',{action:'start',id:'collision',range:env.range},5000),/already in use/);
	assert.equal(await env.remote("require('pi-ide.code_review').active()"),'false');
	assert.equal(await env.remote('vim.api.nvim_buf_is_valid(user)'),'true');
	assert.deepEqual(await env.buffers(),[]);
	assert.equal(await env.remote('#vim.api.nvim_list_tabpages()'),'1');
	await env.runLua('vim.api.nvim_buf_delete(user,{force=true})');
	await ide.callTool('codeReview',{action:'start',id:'collision',range:env.range},5000);
	await ide.callTool('codeReview',{action:'end',id:'collision',revision:0},5000);
	assert.deepEqual(await env.buffers(),[]);
	assert.equal(await env.remote("(function() local n=0;for _,b in ipairs(vim.api.nvim_list_bufs()) do if vim.api.nvim_buf_is_loaded(b) and vim.api.nvim_buf_get_name(b)=='' then n=n+1 end end;return n end)()"),'0');
});

test("revisiting commits in paired layouts never collides with names left behind by renaming role buffers", options, async t => {
	const env = await fixture(t), { call, range, runLua, remote } = env;
	await call("start", undefined, { range });
	await call("jump", 0, { index: 4 });
	await runLua(`review=require('pi-ide.code_review');owned=require('pi-ide.owned_buffers');failures={}
		local notify=vim.notify;vim.notify=function(m,...) if tostring(m):find('unavailable') then failures[#failures+1]=tostring(m) end;return notify(m,...) end
		vim.cmd('PiReview layout stacked')`);
	// A deterministic walk that renames the parent and deleted-file buffers back and forth.
	let seed = 7;
	const rnd = n => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
	for (let i = 0; i < 120; i++) {
		const choice = rnd(3);
		const lua = choice === 0 ? `review.command('commit', ${rnd(4)})` : choice === 1 ? `review.command('jump', ${1 + rnd(12)})`
			: `review.command('${["next", "back", "overview"][rnd(3)]}')`;
		await runLua(lua);
		if (i % 40 === 20) await runLua(`vim.cmd('PiReview layout ${["split", "stacked"][rnd(2)]}')`);
	}
	const state = JSON.parse(await remote(`(function() local strays={}
		for _,b in ipairs(vim.api.nvim_list_bufs()) do local n=vim.api.nvim_buf_get_name(b)
			if n:find('pi%-ide://',1) and not owned.info(b) then strays[#strays+1]=n end end
		return vim.json.encode({strays=strays,failures=failures,active=review.active()}) end)()`));
	assert.deepEqual(state.strays, [], "renames leave no stale pi-ide:// buffers");
	assert.deepEqual(state.failures, [], "paired layouts always attach");
	assert.equal(state.active, true);
	await runLua("vim.cmd('PiReview end')");
});
