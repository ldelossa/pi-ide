import assert from "node:assert/strict";
import { test } from "node:test";
import { connectIde, plugin, setup } from "./helpers/environment.mjs";
import { decode } from "./helpers/contracts.mjs";
import { reviewHistory } from "./helpers/review-history.mjs";
import { reviewRange } from "../review-range.ts";

const options = { skip: !plugin, timeout: 25000 };

test("quiet role formatting preserves basename, fixed counts and aligned hunk line fields", options, async t => {
	const { runLua, remote } = await setup(t,plugin,undefined,{editorOnly:true});
	await runLua(`style=require('pi-ide.review_style');rows={}
		for _,value in ipairs({{'M','very/long/日本語/directory/変更.js','file'},{'›','L5 let active;','hunk'},{'✓','L160 active?.abort();','hunk'}}) do
			local text,color=style.row(44,value[1],value[2],{added=12,deleted=0},0,3,{kind=value[3],current=true,line_digits=3})
			local plus=text:find('+',1,true)
			rows[#rows+1]={text=text,width=vim.fn.strdisplaywidth(text),count=vim.fn.strdisplaywidth(text:sub(1,plus-1)),marks=color.marks}
		end`);
	const rows=JSON.parse(await remote('vim.json.encode(rows)'));
	assert.ok(rows.every(r=>r.width===44));
	assert.equal(new Set(rows.map(r=>r.count)).size,1);
	assert.match(rows[0].text,/変更\.js/);
	assert.match(rows[0].text,/…/);
	assert.ok(rows[0].marks.some(m=>m[2]==='PiIdeReviewCurrentFile'));
	assert.ok(rows.every(r=>r.marks.some(m=>m[2]==='PiIdeReviewMeta')),'Zero counts stay muted');
	assert.equal(rows[1].text.indexOf('let active'),rows[2].text.indexOf('active?.abort'));
});

test("pane headers escape statusline expressions and fit terminal display cells", options, async t => {
	const { runLua, remote }=await setup(t,plugin,undefined,{editorOnly:true});
	await runLua(`style=require('pi-ide.review_style');vim.o.columns=100;win=vim.api.nvim_get_current_win()
		style.header(win,'変更%{1+1}.js','92d446dd · 2/3')
		function header() return vim.api.nvim_eval_statusline(vim.wo[win].winbar,{winid=win,maxwidth=vim.api.nvim_win_get_width(win),use_winbar=true}).str end`);
	const wide=await remote('header()');
	assert.match(wide,/変更%\{1\+1\}\.js/);
	assert.match(wide,/92d446dd/);
	await runLua(`vim.o.columns=28;style.header(win,'変更%{1+1}.js','A much longer revision description')`);
	assert.equal(await remote('vim.fn.strdisplaywidth(header())<=vim.api.nvim_win_get_width(win)'),'true');
	assert.match(await remote('header()'),/変更/);
});

test("quiet review groups follow dark/light colors without replacing global user UI", options, async t => {
	const { runLua,remote }=await setup(t,plugin,undefined,{editorOnly:true});
	await runLua(`style=require('pi-ide.review_style');owned=require('pi-ide.owned_buffers');pool=owned.new('review','theme')
		buf=pool:ensure('tree');vim.api.nvim_set_current_buf(buf);win=vim.api.nvim_get_current_win()
		vim.go.statusline='User statusline';vim.o.tabline='User tabline';vim.o.laststatus=3
		function colors(bg,selected,fg)
			vim.api.nvim_set_hl(0,'NormalFloat',{bg=bg,fg=fg});vim.api.nvim_set_hl(0,'CursorLine',{bg=selected})
			vim.api.nvim_set_hl(0,'Comment',{fg=fg});vim.api.nvim_exec_autocmds('ColorScheme',{})
			style.style(win,'List');style.header(win,'Review','1/7 reviewed')
			return vim.json.encode({normal=vim.api.nvim_get_hl(0,{name='PiIdeReviewNormal',link=false}),
				selected=vim.api.nvim_get_hl(0,{name='PiIdeReviewSelected',link=false}),
				meta=vim.api.nvim_get_hl(0,{name='PiIdeReviewMeta',link=false})})
		end`);
	for(const [bg,selected,fg] of [[0x17212e,0x31465f,0xcdcecf],[0xf0e9e2,0xcedcdb,0x575279]]){
		const state=JSON.parse(await remote(`colors(${bg},${selected},${fg})`));
		assert.deepEqual(state.normal,{bg,fg});assert.equal(state.selected.bg,selected);assert.equal(state.meta.fg,fg);
	}
	assert.equal(await remote("vim.go.statusline=='User statusline' and vim.o.tabline=='User tabline' and vim.o.laststatus==3"),'true');
	assert.equal(await remote("vim.api.nvim_get_hl(0,{name='PiIdeReviewCurrentCommit',link=false}).bold"),'true');
});

test("quiet tree/drawer metadata and footers are non-actions and do not change review state", options, async t => {
	const {workspace,lockDir,runLua,remote}=await setup(t,plugin,undefined,{editorOnly:true});
	await reviewHistory(workspace);const range=await reviewRange(workspace,'main','topic');const ide=await connectIde(t,lockDir);
	const call=async(action,revision,args)=>decode('codeReview',await ide.callTool('codeReview',{id:'quiet',action,revision,...args},5000));
	await runLua('vim.o.lines=70;vim.o.columns=180');await call('start',undefined,{range});
	await runLua(`owned=require('pi-ide.owned_buffers');tree=vim.api.nvim_get_current_buf();treewin=vim.api.nvim_get_current_win()
		local overview=require('pi-ide.code_review').source_window(treewin)
		assert(not vim.wo[overview].wrap and not vim.wo[overview].foldenable and vim.fn.getwininfo(overview)[1].textoff==0)
		assert(vim.api.nvim_win_text_height(overview,{}).all==vim.api.nvim_buf_line_count(vim.api.nvim_win_get_buf(overview)))
		function overview_fits()
			local info=vim.fn.getwininfo(overview)[1]
			for _,line in ipairs(vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(overview),0,-1,false)) do
				if line:find('+',1,true) and line:find('-',1,true) and vim.fn.strdisplaywidth(line)~=info.width-info.textoff then return false end
			end;return true
		end
		assert(overview_fits())`);
	await runLua('vim.o.columns=120');
	assert.equal(await remote('vim.wait(1500,overview_fits)'), 'true');
	await runLua('vim.o.columns=180');
	assert.equal(await remote('vim.wait(1500,overview_fits)'), 'true');
	const lines=JSON.parse(await remote('vim.json.encode(vim.api.nvim_buf_get_lines(tree,0,-1,false))'));
	const subject=lines.find(l=>l.includes('Ignore stale search replies'));
	assert.ok(subject);assert.ok(!subject.includes(range.commits[0].oid.slice(0,7)),'Commit subjects are primary, not hash-prefixed');
	assert.equal(lines.filter(l=>l.includes('Enter Open')).length,1);
	assert.ok(!lines.some(l=>l.includes('L Layout    N Navigator')));
	const metadata=lines.findIndex(l=>l.includes(range.commits[0].oid.slice(0,8))&&l.includes('│'))+1;
	assert.ok(metadata>0,'Expanded commit shows its revision as tree metadata');
	await runLua(`vim.api.nvim_win_set_cursor(treewin,{${metadata},0});vim.api.nvim_exec_autocmds('CursorMoved',{})`);
	assert.match(await remote('vim.api.nvim_get_current_line()'),/search\.js/);
	assert.equal((await call('status')).revision,0);
	await runLua(`vim.api.nvim_win_set_cursor(treewin,{vim.api.nvim_buf_line_count(tree),0});vim.api.nvim_exec_autocmds('CursorMoved',{})`);
	assert.match(await remote('vim.api.nvim_get_current_line()'),/Test out-of-order replies/);
	const pos=await call('jump',0,{index:4});await call('note',1,{note:'A terse contextual hint.'});
	for(const name of ['inline','stacked','split']){
		await runLua(`vim.cmd('PiReview layout ${name}');for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do
			local info=owned.info(vim.api.nvim_win_get_buf(w));if info and info.role=='commits' then
				vim.api.nvim_set_current_win(w);vim.api.nvim_win_set_cursor(w,{1,0});vim.api.nvim_exec_autocmds('CursorMoved',{})
				assert(vim.api.nvim_win_get_cursor(w)[1]>1);assert(vim.api.nvim_get_current_line():find('All changes',1,true))
			end end`);
		assert.deepEqual(await call('status'),pos);
	}
	await call('end',1);
});

test("dense tree numbers commits, guides files and hunks, and keeps hunk state glyphs on hunk rows", options, async t => {
	const {workspace,lockDir,runLua,remote}=await setup(t,plugin,undefined,{editorOnly:true});
	await reviewHistory(workspace);const range=await reviewRange(workspace,'main','topic');const ide=await connectIde(t,lockDir);
	const call=async(action,revision,args)=>decode('codeReview',await ide.callTool('codeReview',{id:'dense',action,revision,...args},5000));
	await runLua('vim.o.lines=60;vim.o.columns=180');await call('start',undefined,{range});
	await runLua("tree=vim.api.nvim_get_current_buf()");
	await call('jump',0,{index:3});await call('mark',1);await call('jump',2,{index:4});
	const lines=JSON.parse(await remote("vim.json.encode(vim.api.nvim_buf_get_lines(tree,0,-1,false))"));
	const body=lines.slice(0,lines.findIndex(l=>l.includes('Enter Open')));
	const content=body.slice(0,body.length-[...body].reverse().findIndex(l=>l.trim()!==''));
	assert.ok(!content.some(l=>l.trim()===''),'Dense: no blank rows between commits:\n'+content.join('\n'));
	assert.match(content[0],/ · 3 commits/);
	assert.match(content.find(l=>l.includes('Ignore stale search replies')),/^▸ 1  /);
	assert.match(content.find(l=>l.includes('Cancel superseded requests')),/^▾ 2  /);
	assert.match(content.find(l=>l.includes('Test out-of-order replies')),/^▸ 3  /);
	const meta=content.find(l=>l.includes(range.commits[1].oid.slice(0,8)));
	assert.match(meta,/^  │  [0-9a-f]{8} · checked out/);
	assert.match(content.find(l=>l.includes('search.js')),/^  ├─ M search\.js/);
	assert.match(content.find(l=>l.includes('transport.js')),/^  └─ M transport\.js/);
	assert.match(content.find(l=>l.includes('L5')),/^  │  ├─ ✓ L5 /,'reviewed hunk');
	assert.match(content.find(l=>l.includes('L16')),/^  │  └─ ● L16 /,'current hunk');
	assert.match(content.find(l=>l.includes('L1 ')),/^     └─ ○ L1 /,'unseen hunk under the last file');
	assert.ok(!content.some(l=>/^\s*›/.test(l)),'› no longer doubles as a commit and hunk marker');
	const marks=JSON.parse(await remote(`(function()local ns=vim.api.nvim_get_namespaces()['pi-ide-review'];local out={}
		for _,m in ipairs(vim.api.nvim_buf_get_extmarks(tree,-1,0,-1,{details=true}))do if m[4].hl_group=='PiIdeReviewGuide' then out[#out+1]=m[2] end end;return vim.json.encode(out)end)()`));
	assert.ok(marks.length>=6,'Guides are dimmed');
	const meta_rows=JSON.parse(await remote(`(function()local out={}
		for _,m in ipairs(vim.api.nvim_buf_get_extmarks(tree,-1,0,-1,{details=true}))do if m[4].hl_group=='PiIdeReviewMeta' and m[3]>0 then out[#out+1]=m[2] end end;return vim.json.encode(out)end)()`));
	const row=name=>lines.findIndex(l=>l.includes(name));
	assert.ok(meta_rows.includes(row(range.commits[1].oid.slice(0,8))),'Revision metadata is muted');
	assert.ok(!meta_rows.includes(row('Cancel superseded requests')),'The open commit subject is not muted');
	await call('end',3);
});
