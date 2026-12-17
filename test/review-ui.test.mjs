import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { connectIde, luaVal, plugin, setup } from "./helpers/environment.mjs";
import { decode } from "./helpers/contracts.mjs";
import { reviewHistory } from "./helpers/review-history.mjs";
import { reviewRange } from "../review-range.ts";

const options = { skip: !plugin, timeout: 25000 };

test("review peek shares walkthrough chrome, sizes to content and never changes source bytes", options, async t => {
	const { workspace, runLua, remote } = await setup(t, plugin, undefined, { editorOnly: true });
	await writeFile(join(workspace, "source.js"), Array.from({ length: 80 }, (_, i) => `source row ${i + 1}`).join("\n") + "\n");
	await runLua(`vim.o.lines=65; vim.o.columns=150; vim.cmd.edit('source.js')
		parent=vim.api.nvim_get_current_win(); original=vim.api.nvim_get_current_buf()
		vim.api.nvim_win_set_cursor(parent,{20,0}); vim.cmd('normal! zt'); vim.cmd('redraw')
		before=vim.fn.screenpos(parent,21,1).row
		note=require('pi-ide.review_note'); reserved=0
		assert(note.show(parent,20,'A fuller explanation.\\n\\nThis matters to the broader change.', 'Hunk 1/2 · source.js:20',
			function(n) reserved=n end, function() dismissed=true end)); vim.cmd('redraw')`);
	const state = JSON.parse(await remote(`vim.json.encode({reserved=reserved, cursor=vim.api.nvim_win_get_cursor(parent),
		shift=vim.fn.screenpos(parent,21,1).row-before, source=vim.api.nvim_buf_get_lines(original,19,21,false),
		marks=#vim.api.nvim_buf_get_extmarks(original,vim.api.nvim_get_namespaces()['pi-ide-review-peek'],0,-1,{}),
		namespace=vim.api.nvim_get_namespaces()['pi-ide-review-peek'],
		pane=(function() for _,w in ipairs(vim.api.nvim_list_wins()) do if note.is_window(w) then
			local c=vim.api.nvim_win_get_config(w); local border={}
			for _,part in ipairs(c.border) do border[#border+1]=type(part)=='table' and part[1] or part end
			return {border=border,width=c.width,col=c.col,hl=vim.wo[w].winhl,lines=vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(w),0,-1,false),
				top=vim.api.nvim_win_get_position(w)[1]+1,anchor=vim.fn.screenpos(parent,20,1).row}
		end end end)()})`));
	assert.equal(state.reserved, 5);
	assert.deepEqual(state.pane.border, ["", "", "", "", "", " ", "", ""]);
	assert.equal(state.pane.width, 150);
	assert.equal(state.pane.col, 0);
	assert.doesNotMatch(state.pane.hl, /PiIdeReviewSolidBorder/);
	assert.deepEqual(state.pane.lines, ["A fuller explanation.", "", "This matters to the broader change."]);
	assert.equal(state.pane.top + state.reserved, state.pane.anchor, "Hint must precede the anchor line, including its whole source row");
	assert.equal(state.shift, state.reserved);
	assert.equal(state.marks, 1);
	assert.deepEqual(state.source, ["source row 20", "source row 21"]);
	assert.deepEqual(state.cursor, [20, 0]);
	await runLua("note.focus(); assert(note.source_window(vim.api.nvim_get_current_win())==parent); note.close(true)");
	assert.equal(await remote("vim.json.encode({reserved,dismissed,#vim.api.nvim_buf_get_extmarks(original," + state.namespace + ",0,-1,{})})"), "[0,true,0]");
});

test("compact review notes measure wrapped Unicode rows and preserve scroll and source association", options, async t => {
	const { workspace, runLua, remote } = await setup(t, plugin, undefined, { editorOnly: true });
	await writeFile(join(workspace, "source.js"), Array.from({ length: 100 }, (_, i) => `source row ${i + 1}`).join("\n") + "\n");
	await runLua(`vim.o.lines=50; vim.o.columns=100; vim.cmd.edit('source.js')
		parent=vim.api.nvim_get_current_win(); original=vim.api.nvim_get_current_buf()
		vim.api.nvim_win_set_cursor(parent,{20,0}); vim.cmd('normal! zt')
		note=require('pi-ide.review_note')
		function show(text)
			assert(note.show(parent,20,text,'Hunk 1/2',function(n) reserved=n end,function() dismissed=true end,'source.js:20'))
			note.focus(); pane=vim.api.nvim_get_current_win(); vim.api.nvim_set_current_win(parent)
		end
		show('One short sentence.')`);
	assert.equal(await remote("reserved"), "3");
	assert.match(await remote("vim.wo[pane].winbar"), /Hunk 1\/2.*source.js:20/);
	await runLua(`show(string.rep('変更🚀 ',200)); content=table.concat(vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(pane),0,-1,false),'\\n')`);
	assert.equal(await remote("reserved"), "10");
	assert.equal(await remote("vim.api.nvim_win_text_height(pane,{}).all>8"), "true");
	await runLua("note.scroll('<C-e>')");
	assert.equal(await remote("note.save().skipcol>0"), "true");
	await runLua("saved=note.save(); assert(note.reflow()); note.restore(saved)");
	assert.equal(await remote("note.save().skipcol>0"), "true");
	await runLua(`vim.o.columns=48; assert(note.reflow()); note.focus()
		assert(note.source_window(vim.api.nvim_get_current_win())==parent)`);
	assert.equal(await remote("note.height()<=10 and note.height()>=3"), "true");
	assert.equal(await remote("table.concat(vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(pane),0,-1,false),'\\n')==content"), "true");
	await runLua(`vim.api.nvim_set_current_win(parent); vim.api.nvim_win_set_cursor(parent,{18,0}); vim.cmd('redraw'); assert(note.reflow())`);
	assert.equal(await remote("vim.api.nvim_win_get_cursor(parent)[1]"), "18");
	// Scrolled away: the pane hides but its reserved rows stay, so nothing jumps.
	await runLua(`vim.api.nvim_win_set_cursor(parent,{100,0}); vim.cmd('normal! zb'); vim.cmd('redraw'); kept=note.height(); local ok,off=note.reflow(); assert(ok and off)`);
	assert.equal(await remote("note.offscreen() and note.height()==kept and kept>=3"), "true");
	assert.equal(await remote("vim.api.nvim_win_get_config(pane).hide"), "true");
	assert.equal(await remote("#vim.api.nvim_buf_get_extmarks(original,vim.api.nvim_get_namespaces()['pi-ide-review-peek'],0,-1,{})>0"), "true");
	await runLua(`vim.api.nvim_win_set_cursor(parent,{20,0}); vim.cmd('normal! zz'); vim.cmd('redraw'); local ok,off=note.reflow(); assert(ok and not off)`);
	assert.equal(await remote("vim.api.nvim_win_get_config(pane).hide"), "false");
	await runLua(`vim.api.nvim_win_set_cursor(parent,{20,0}); show('Restored from cache.'); vim.api.nvim_win_set_buf(parent,vim.api.nvim_create_buf(false,true)); assert(not note.reflow())`);
	assert.equal(await remote("note.height()"), "0");
});

test("review rows keep icon and count columns fixed while Unicode labels truncate", options, async t => {
	const { runLua, remote } = await setup(t, plugin, undefined, { editorOnly: true });
	await runLua(`format=require('pi-ide.review_style'); rows={}
		for _,label in ipairs({'short.js','very/long/path/to/a/file/with/a/long/name.js','日本語/🚀/変更ファイル.js'}) do
			local value=format.row(38,'M',label,{added=12,deleted=3},2,3)
			local plus=value:find('+',1,true)
			rows[#rows+1]={text=value,width=vim.fn.strdisplaywidth(value), icon=value:find('M'),
				countColumn=vim.fn.strdisplaywidth(value:sub(1,plus-1))}
		end`);
	const rows = JSON.parse(await remote("vim.json.encode(rows)"));
	assert.ok(rows.every(r => r.width === 38 && r.icon === 3));
	assert.equal(new Set(rows.map(r => r.countColumn)).size, 1);
	assert.match(rows[1].text, /…/);
	assert.match(rows[2].text, /日本語/);
	assert.ok(rows.every(r => /\+\s*12\s+-\s*3$/.test(r.text)));
	await runLua(`columns={}; for _,count in ipairs({1,12,999}) do
		local value=format.row(38,'M','different.js',{added=count,deleted=count},2,3)
		columns[#columns+1]={value:find('+',1,true),value:find('-',1,true)}
	end`);
	const columns = JSON.parse(await remote("vim.json.encode(columns)"));
	assert.ok(columns.every(c => c[0] === columns[0][0] && c[1] === columns[0][1]));
});

test("review Git markers distinguish additions, replacements and deletion boundaries across layouts", options, async t => {
	const { workspace, lockDir, runLua, remote } = await setup(t, plugin, undefined, { editorOnly: true });
	const { git } = await reviewHistory(workspace);
	const ide = await connectIde(t, lockDir);
	let id = "signs";
	const call = async (action, revision, args) => decode("codeReview", await ide.callTool("codeReview", { id, action, revision, ...args }, 5000));
	const pinned = await reviewRange(workspace, "main", "topic");
	await runLua(`stats={}; for _,commit in ipairs(vim.json.decode(${luaVal(JSON.stringify(pinned.commits))})) do stats[#stats+1]=require('pi-ide.review_style').stats(commit.hunks) end`);
	const expected = [];
	for (const commit of pinned.commits) {
		const counts = (await git("diff", "--numstat", commit.parent, commit.oid)).split("\n").map(line => line.split("\t").slice(0, 2).map(Number));
		expected.push(counts.reduce((sum, [added, deleted]) => ({ added: sum.added + added, deleted: sum.deleted + deleted }), { added: 0, deleted: 0 }));
	}
	assert.deepEqual(JSON.parse(await remote("vim.json.encode(stats)")), expected);
	await call("start", undefined, { range: pinned });
	await call("jump", 0, { index: 2 });
	await runLua(`right=require('pi-ide.code_review').source_window(vim.api.nvim_get_current_win())
		buf=vim.api.nvim_win_get_buf(right); ns=vim.api.nvim_get_namespaces()['pi-ide-code-review']
		function signs()
			local result={}
			for _,mark in ipairs(vim.api.nvim_buf_get_extmarks(buf,ns,0,-1,{details=true})) do
				if mark[4].sign_text then result[#result+1]={row=mark[2],text=vim.trim(mark[4].sign_text),group=mark[4].sign_hl_group,line=mark[4].line_hl_group} end
			end
			return vim.json.encode(result)
		end`);
	const before = JSON.parse(await remote("signs()"));
	assert.equal(before.filter(s => s.group === "PiIdeReviewAdded").length, 1);
	assert.equal(before.filter(s => s.group === "PiIdeReviewChanged").length, 2);
	await runLua('vim.cmd("PiReview layout split")');
	const paired = JSON.parse(await remote("signs()"));
	assert.deepEqual(paired.map(({ row, text, group }) => ({ row, text, group })), before.map(({ row, text, group }) => ({ row, text, group })));
	assert.ok(paired.every(s => !s.line), "native paired diff highlighting must not be overridden");
	await call("end", 1);
	assert.equal(await remote("#vim.api.nvim_buf_get_extmarks(buf,ns,0,-1,{})"), "0");

	await git("switch", "topic");
	const path = join(workspace, "search.js");
	await writeFile(path, (await readFile(path, "utf8")).split("\n").slice(1).join("\n"));
	await git("add", "search.js");
	await git("commit", "-qm", "Remove the obsolete import");
	const range = await reviewRange(workspace, "main", "HEAD");
	await git("switch", "main");
	id = "deletion";
	await call("start", undefined, { range });
	await call("jump", 0, { index: range.commits.flatMap(c => c.hunks).length });
	await runLua("right=require('pi-ide.code_review').source_window(vim.api.nvim_get_current_win()); buf=vim.api.nvim_win_get_buf(right)");
	const deleted = JSON.parse(await remote("signs()"));
	assert.ok(deleted.some(s => s.row === 0 && s.text === "▔" && s.group === "PiIdeReviewDeleted"));
	assert.equal(await remote("table.concat(vim.api.nvim_buf_get_lines(buf,0,-1,false),'\\n')"), await git("show", `${range.head}:search.js`));
	await call("end", 1);
});

test("paired review peeks keep replaced lines and following context aligned", options, async t => {
	const { workspace, lockDir, runLua, remote } = await setup(t, plugin, undefined, { editorOnly: true });
	const { git } = await reviewHistory(workspace);
	await git("switch", "topic");
	const path = join(workspace, "search.js");
	const lines = (await readFile(path, "utf8")).split("\n");
	const row = lines.findIndex(line => line.includes("new URLSearchParams"));
	lines[row] = "  const params = new URLSearchParams({ q: query.trim() });";
	await writeFile(path, lines.join("\n"));
	await git("add", "search.js");
	await git("commit", "-qm", "Normalize search input");
	const range = await reviewRange(workspace, "main", "HEAD");
	await git("switch", "main");
	await runLua("vim.o.lines=70; vim.o.columns=180");
	const ide = await connectIde(t, lockDir);
	const call = async (action, revision, args) => decode("codeReview", await ide.callTool("codeReview", { id: "alignment", action, revision, ...args }, 5000));
	await call("start", undefined, { range });
	await call("jump", 0, { index: range.commits.flatMap(c => c.hunks).length });
	await runLua('vim.cmd("PiReview layout split")');
	assert.equal((await call("note", 1, { note: "Normalize the query before constructing the request.\n\nThis builds on the earlier request-ordering changes." })).shown, true);
	const aligned = JSON.parse(await remote(`(function()
		vim.cmd('redraw')
		local right=require('pi-ide.code_review').source_window(vim.api.nvim_get_current_win())
		local parent
		for _,win in ipairs(vim.api.nvim_tabpage_list_wins(0)) do if vim.wo[win].diff and win~=right then parent=win end end
		local result={}
		for _,line in ipairs({${row + 1},${row + 2}}) do
			result[#result+1]={vim.fn.screenpos(right,line,1).row, vim.fn.screenpos(parent,line,1).row}
		end
		return vim.json.encode(result)
	end)()`));
	assert.ok(aligned.every(([a, b]) => a > 0 && a === b), JSON.stringify(aligned));
	await call("end", 1);
});
