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
	const call = async (action, revision, args = {}) => decode("codeReview", await ide.callTool("codeReview", { id: "details", action, revision, ...args }, 5000));
	await call("start", undefined, { range });
	await env.runLua(`tree=vim.api.nvim_get_current_win();details=require('pi-ide.review_details');owned=require('pi-ide.owned_buffers')
		function row_of(text) for i,l in ipairs(vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(tree),0,-1,false)) do if l:find(text,1,true) then return i end end end
		function popup() for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do if details.is_window(w) then return w end end end
		function state() local w=popup();if not w then return vim.json.encode({open=false,current=vim.api.nvim_get_current_win()==tree}) end
			local b=vim.api.nvim_win_get_buf(w);local c=vim.api.nvim_win_get_config(w);local i=owned.info(b)
			return vim.json.encode({open=true,lines=vim.api.nvim_buf_get_lines(b,0,-1,false),role=i and i.role,name=vim.api.nvim_buf_get_name(b),
				focused=vim.api.nvim_get_current_win()==w,current=vim.api.nvim_get_current_win()==tree,winbar=vim.wo[w].winbar,col=c.col,
				top=c.row,cursor_row=vim.fn.screenpos(tree,vim.api.nvim_win_get_cursor(tree)[1],1).row-1,col_base=vim.api.nvim_win_get_position(tree)[2],
				tree_width=vim.api.nvim_win_get_width(tree),guicursor=vim.o.guicursor,footer=c.footer}) end`);
	const state = async () => JSON.parse(await env.remote("state()"));
	return { ...env, range, call, state };
}

test("d previews commit details beside the row, a second d focuses, and q/Esc/Ctrl-[ or moving dismiss", options, async t => {
	const e = await session(t);
	const before = await e.call("status");
	await e.runLua("vim.api.nvim_set_current_win(tree);vim.api.nvim_win_set_cursor(tree,{row_of('Cancel superseded requests'),0});vim.cmd('normal d')");
	let s = await e.state();
	assert.equal(s.open, true); assert.equal(s.current, true, "preview keeps focus in the tree");
	assert.equal(s.role, "details"); assert.match(s.name, /^pi-ide:\/\/review\/details\/details$/);
	// Header: the subject, with the short hash and position at the right edge.
	assert.match(s.winbar, /Cancel superseded requests/); assert.match(s.winbar, /%=[0-9a-f]{8} · 2\/3 $/);
	assert.match(s.lines[0], /^Author +Review Fixture  fixture@example\.invalid$/);
	assert.match(s.lines[1], /^Authored +(just now|\d+ \w+ ago) · \d{4}-\d\d-\d\d \d\d:\d\d [+-]\d{4}$/);
	assert.ok(!s.lines.some(l => l.startsWith("Committed")), "committed omitted when identical to authored");
	assert.match(s.lines.find(l => l.startsWith("State")), /^State +(preview, not checked out|checked out)$/);
	assert.ok(s.lines.some(l => /^─+$/.test(l)), "a rule separates metadata from the message");
	assert.ok(!s.lines.includes("Cancel superseded requests"), "the subject is the header, not repeated in the body");
	assert.equal(s.col, s.col_base + s.tree_width + 1, "right of the sidebar");
	assert.equal(s.top, s.cursor_row, "header on the commit row's screen line");
	assert.deepEqual(s.footer.map(c => c[0].trim()).filter(Boolean), ["c", "Copy hash", "d", "Focus", "q", "Close"]);
	// Second d focuses; the popup body has a normal text cursor.
	await e.runLua("vim.cmd('normal d')");
	s = await e.state();
	assert.equal(s.focused, true); assert.ok(!s.guicursor.includes("PiIdeMenuCursor"));
	assert.deepEqual(s.footer.map(c => c[0].trim()).filter(Boolean), ["c", "Copy hash", "q", "Close", "Esc", "Back"]);
	// c copies the full hash to the unnamed register.
	await e.runLua("vim.fn.setreg('\"','');vim.cmd('normal c')");
	assert.equal(await e.remote("vim.fn.getreg('\"')"), e.range.commits[1].oid);
	assert.equal((await e.state()).open, true, "copying keeps the popup open");
	await e.runLua("vim.cmd('normal q')");
	s = await e.state();
	assert.equal(s.open, false); assert.equal(s.current, true, "q returns to the tree");
	assert.equal(await e.remote("vim.api.nvim_win_get_cursor(tree)[1]==row_of('Cancel superseded requests')"), "true");
	// Escape and Ctrl-[ after focusing.
	for (const key of ["<Esc>", "<C-[>"]) {
		await e.runLua(`vim.cmd('normal d');vim.cmd('normal d');vim.api.nvim_feedkeys(vim.keycode('${key}'),'mx',false)`);
		s = await e.state();
		assert.equal(s.open, false, key); assert.equal(s.current, true);
	}
	// Moving the tree cursor dismisses an unfocused preview.
	await e.runLua("vim.cmd('normal d');vim.api.nvim_win_set_cursor(tree,{row_of('Ignore stale search replies'),0});vim.api.nvim_exec_autocmds('CursorMoved',{})");
	assert.equal((await e.state()).open, false);
	// d on a non-commit row does nothing.
	await e.runLua("vim.cmd('normal G');vim.cmd('normal d')");
	assert.equal((await e.state()).open, false);
	assert.deepEqual(await e.call("status"), before, "details never change the review position");
});

test("d on All changes shows a branch summary, and the Commits drawer supports d too", options, async t => {
	const e = await session(t);
	await e.runLua("vim.api.nvim_set_current_win(tree);vim.api.nvim_win_set_cursor(tree,{row_of('All changes'),0});vim.cmd('normal d')");
	let s = await e.state();
	assert.match(s.winbar, /All changes/); assert.match(s.winbar, /%=[0-9a-f]{8}\.\.[0-9a-f]{8} $/);
	assert.match(s.lines.find(l => l.startsWith("Commits")), /3$/);
	assert.match(s.lines.find(l => l.startsWith("Author")), /Review Fixture/);
	assert.ok(s.lines.some(l => /^Dates +(just now|\d+ \w+ ago) · \d{4}-\d\d-\d\d/.test(l)));
	const list = s.lines.slice(-3);
	e.range.commits.forEach((c, i) => assert.match(list[i], new RegExp(`^${i + 1}  ${c.subject} +${c.oid.slice(0, 8)}$`)));
	assert.deepEqual(s.footer.map(c => c[0].trim()).filter(Boolean).slice(0, 2), ["c", "Copy range"]);
	await e.runLua("vim.cmd('normal q')");
	const pos = await e.call("jump", 0, { index: 4 });
	await e.runLua(`vim.cmd('PiReview layout split');for _,w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do local i=owned.info(vim.api.nvim_win_get_buf(w))
		if i and i.role=='commits' then tree=w;vim.api.nvim_set_current_win(w) end end`);
	// Let the layout's scheduled resize refresh settle the drawer cursor first.
	await e.remote("vim.wait(200)");
	await e.runLua(`vim.api.nvim_win_set_cursor(tree,{row_of('Test out-of-order replies'),0});vim.cmd('normal d')`);
	s = await e.state();
	assert.equal(s.open, true, JSON.stringify(s)); assert.match(s.winbar, /Test out-of-order replies.*3\/3/);
	await e.runLua("vim.cmd('PiReview layout inline')");
	assert.equal((await e.state()).open, false, "relayout closes the popup");
	await e.call("end", (await e.call("status")).revision);
	assert.equal(pos.index, 4);
});

test("trailers render as header fields with short labels, muted emails and a body without them", options, async t => {
	const env = await setup(t, plugin, undefined, { editorOnly: true });
	const out = JSON.parse(await env.remote(`(function()
		local d=require('pi-ide.review_details')
		local c={oid=string.rep('a',40),parent=string.rep('b',40),subject='Use a constant transport',
			message='Use a constant transport\\n\\nBody text.\\n\\nCo-authored-by: Ada <ada@example.com>\\nFixes: #42',
			description='Use a constant transport\\n\\nBody text.',author='Review Fixture',authorEmail='fixture@example.invalid',
			authorDate='2026-12-16T14:03:05-05:00',committer='Review Fixture',committerEmail='fixture@example.invalid',committerDate='2026-12-16T14:03:05-05:00',
			trailers={{key='Co-authored-by',value='Ada <ada@example.com>'},{key='Co-authored-by',value='Grace <grace@example.com>'},
				{key='Signed-off-by',value='Review Fixture <fixture@example.invalid>'},{key='Fixes',value='#42'},{key='Bug-Tracker-URL',value='https://example.invalid/42'}}}
		local lines,marks=d.content({commits={c},git={head=''}},1,os.time())
		local muted={};for _,m in ipairs(marks) do if m[4]=='PiIdeReviewHintSubtle' then muted[#muted+1]=lines[m[1]]:sub(m[2]+1,m[3]) end end
		return vim.json.encode({lines=lines,muted=muted}) end)()`));
	const fields = out.lines.slice(0, out.lines.findIndex(l => /^─+$/.test(l)));
	assert.deepEqual(fields.map(l => l.split(/\s{2,}|\s(?=\S)/)[0]), ["Author", "Authored", "Co-author", "Co-author", "Signed-off", "Fixes", "Bug-Tracker-URL", "State"],
		"every trailer stays present");
	const column = fields[0].indexOf("Review");
	assert.ok(fields.every(l => l.length > column && l[column - 1] === " " && l[column] !== " "), "values share one column:\n" + fields.join("\n"));
	assert.ok(column >= "Bug-Tracker-URL".length + 1);
	assert.ok(out.muted.includes("<ada@example.com>") && out.muted.includes("<grace@example.com>"));
	assert.ok(!out.muted.includes("#42"));
	assert.ok(!out.lines.some(l => /^(Co-authored-by|Fixes):/.test(l)), "trailers are not repeated in the body");
	assert.deepEqual(out.lines.slice(-1), ["Body text."], "the body follows the rule; the subject is the header");
});

test("commit messages reflow: hard-wrapped paragraphs rejoin, code, lists, quotes and long URLs keep their lines", options, async t => {
	const env = await setup(t, plugin, undefined, { editorOnly: true });
	const message = [
		"Return SPI from XFRM state", "",
		"When we install the XFRM states, we return any error we hit with",
		"the SPI for the state. That helps us identify the problematic state",
		"when we log the error.", "",
		"    SPI_new_keys = SPI_old_keys | (1 << 31)", "",
		"- first item that is long enough to wrap around the configured width",
		"  and continues here",
		"- second", "",
		"> quoted line stays", "",
		"See https://example.invalid/a/very/long/path/that/does/not/fit/in/the/popup/width/at/all",
	].join("\n");
	const out = JSON.parse(await env.remote(`(function()
		local d=require('pi-ide.review_details')
		local c={oid=string.rep('a',40),parent=string.rep('b',40),subject='Return SPI from XFRM state',message=${JSON.stringify(message)},
			author='Paul',authorEmail='paul@example.invalid',authorDate='2026-12-15T11:24:00+01:00',
			committer='Paul',committerEmail='paul@example.invalid',committerDate='2026-12-17T15:58:00+01:00'}
		local lines,marks=d.content({commits={c},git={head=string.rep('a',40)}},1,os.time(),40)
		local code,added={},{}
		for _,m in ipairs(marks) do
			if m[4]=='PiIdeReviewHintCode' then code[#code+1]=lines[m[1]] end
			if m[4]=='PiIdeReviewHintAdded' then added[#added+1]=lines[m[1]]:sub(m[2]+1,m[3]) end
		end
		return vim.json.encode({lines=lines,code=code,added=added}) end)()`));
	const rule = out.lines.findIndex(l => /^─+$/.test(l));
	const body = out.lines.slice(rule + 1);
	assert.ok(body.every(l => l.length <= 40 || l.startsWith("    ") || /^https:\/\//.test(l)), body.join("\n"));
	assert.deepEqual(body.slice(0, 4), ["When we install the XFRM states, we", "return any error we hit with the SPI for", "the state. That helps us identify the", "problematic state when we log the error."]);
	assert.deepEqual(out.code, ["    SPI_new_keys = SPI_old_keys | (1 << 31)"]);
	const item = body.findIndex(l => l.startsWith("- first"));
	assert.ok(body[item + 1].startsWith("  "), "list continuation is indented under the item");
	assert.ok(body.some(l => l === "- second"));
	assert.ok(body.includes("> quoted line stays"));
	assert.ok(body.some(l => /^https:\/\/example\.invalid\/a\/very\/long/.test(l)), "a long URL keeps its own line unbroken");
	// Different committer date, same person; checked out state.
	assert.match(out.lines.find(l => l.startsWith("Committed")), /^Committed +\S.* · 2026-12-17 15:58 \+0100, same person$/);
	assert.deepEqual(out.added, ["checked out"]);
});
