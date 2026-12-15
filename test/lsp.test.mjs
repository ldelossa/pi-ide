import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { applyLspTextEdits } from "../lsp-tools.ts";
import { payload } from "./helpers/contracts.mjs";
import { setup, plugin, tabs, draftLine, ack, invoke, luaVal } from "./helpers/environment.mjs";

test("LSP text edits preserve encoding, CRLF, BOM and same-position insertion order", () => {
	const base = "\ufeff🚀 target\r\nsecond\r\n";
	const edit = (start, end, newText) => ({ range: { start: { line: 0, character: start }, end: { line: 0, character: end } }, newText });
	assert.equal(applyLspTextEdits(base, [edit(3, 9, "new\nline")], "utf-16"), "\ufeff🚀 new\r\nline\r\nsecond\r\n");
	assert.equal(applyLspTextEdits(base, [edit(5, 5, "a"), edit(5, 5, "b")], "utf-8"), "\ufeff🚀 abtarget\r\nsecond\r\n");
	assert.equal(applyLspTextEdits(base, [edit(2, 8, "ref")], "utf-32"), "\ufeff🚀 ref\r\nsecond\r\n");
	assert.throws(() => applyLspTextEdits(base, [edit(1, 3, "bad")], "utf-16"), /splits a Unicode/);
	assert.throws(() => applyLspTextEdits(base, [edit(3, 6, "bad"), edit(5, 6, "bad")], "utf-16"), /overlap/);
	// Reversed range.
	assert.throws(() => applyLspTextEdits(base, [edit(9, 3, "bad")], "utf-16"), /reversed range/);
	// Invalid replacement text: NUL and non-UTF-8 bytes.
	assert.throws(() => applyLspTextEdits(base, [edit(3, 9, "a\u0000b")], "utf-16"), /Invalid LSP replacement/);
	assert.throws(() => applyLspTextEdits(base, [edit(3, 9, "\uD800")], "utf-16"), /Invalid LSP replacement/);
	// Unknown position encoding.
	assert.throws(() => applyLspTextEdits(base, [edit(3, 9, "ok")], "utf-7"), /Unknown LSP position encoding/);
	// Non-list or oversized edit list.
	assert.throws(() => applyLspTextEdits(base, "nope", "utf-16"), /Invalid or oversized LSP text edit list/);
	assert.throws(() => applyLspTextEdits(base, Array.from({ length: 4001 }, () => edit(3, 9, "x")), "utf-16"), /Invalid or oversized/);
	// Position out of range: line past end and column past end.
	assert.throws(() => applyLspTextEdits(base, [{ range: { start: { line: 3, character: 0 }, end: { line: 3, character: 1 } }, newText: "x" }], "utf-16"), /past the source snapshot/);
	assert.throws(() => applyLspTextEdits(base, [{ range: { start: { line: 0, character: 99 }, end: { line: 0, character: 99 } }, newText: "x" }], "utf-16"), /outside the source snapshot/);
	// Negative position.
	assert.throws(() => applyLspTextEdits(base, [edit(-1, 3, "x")], "utf-16"), /Invalid LSP edit position/);
	// Empty edit list applies cleanly as a no-op.
	assert.equal(applyLspTextEdits(base, [], "utf-16"), base);
	// Missing range is invalid.
	assert.throws(() => applyLspTextEdits(base, [{ newText: "x" }], "utf-16"), /Invalid LSP replacement/);
});

test("LSP queries use attached clients; edits require review and multi-file or resource edits never stage", { skip: !plugin, timeout: 30000 }, async (t) => {
	const { workspace, remote, runLua, prompt, notification, toolResult } = await setup(t, plugin);
	const source = join(workspace, "source.txt"), secondary = join(workspace, "other.txt");
	const fixture = fileURLToPath(new URL("./lsp-fixture.mjs", import.meta.url));
	const original = "🚀 target\n";
	await runLua("vim.o.autoread = false");
	await writeFile(source, original);
	await writeFile(secondary, original);
	await runLua(`vim.cmd.edit(${JSON.stringify(source)}); local id = vim.lsp.start({ name = 'fixture-lsp', cmd = {${JSON.stringify(process.execPath)}, ${JSON.stringify(fixture)}}, root_dir = vim.uv.cwd() }); assert(id); assert(vim.wait(4000, function() return #vim.lsp.get_clients({bufnr=0}) == 1 end))`);
	const at = { path: "source.txt", line: 1, column: 6 };
	const result = async (tool, args = at) => {
		const records = await prompt(tool, invoke(tool, args), ack);
		const end = toolResult(records);
		assert.equal(end?.isError, false, JSON.stringify(end));
		return end.result.content[0].text;
	};
	assert.match(await result("lsp_servers", { path: at.path }), /fixture-lsp/);
	assert.equal(JSON.parse(await result("lsp_wait_ready", { path: at.path })).status, "unknown");
	assert.match(await result("lsp_definition"), /"positionEncoding":"utf-16"/);
	assert.match(await result("lsp_incoming_calls"), /caller/);
	assert.match(await result("lsp_supertypes"), /parent/);
	assert.match(await result("lsp_prepare_rename"), /placeholder/);
	assert.match(await result("lsp_rename", { ...at, new_name: "multi" }), /Multi-file edits/);
	assert.match(await result("lsp_rename", { ...at, new_name: "resource" }), /create\/delete\/move/);
	assert.equal(await remote(tabs), "1");
	assert.equal(await readFile(secondary, "utf8"), original);
	const listed = JSON.parse(await result("lsp_code_actions"));
	const actions = listed.result.actions;
	assert.match(actions[0].unavailable, /commands are not executed/);
	assert.equal(actions.at(-1).title, "a".repeat(299)); // UTF-8 clipping must not disconnect the editor
	assert.match(await result("lsp_stage_code_action", { path: at.path, action_id: actions[1].id }), /pending IDE review/);
	assert.equal(await readFile(source, "utf8"), original);
	await runLua("vim.cmd.tabclose()");
	await notification("Review discarded:");
	assert.match(await result("lsp_rename", { ...at, new_name: "renamed" }), /pending IDE review/);
	assert.equal(await remote(draftLine), "🚀 renamed");
	assert.equal(await readFile(source, "utf8"), original);
	await runLua("vim.cmd.write()");
	await notification("Saved IDE review:");
	assert.equal(await readFile(source, "utf8"), "🚀 renamed\n");
	assert.match(await result("read_editor_buffer", { path: at.path }), /🚀 renamed/);
	assert.equal(await remote("tostring(vim.o.autoread)"), "false");
	assert.match(await result("lsp_format", { path: at.path }), /pending IDE review/);
	await runLua("vim.cmd.tabclose()");
	await notification("Review discarded: " + source);
	await runLua("vim.api.nvim_buf_set_lines(0, 0, 1, false, {'unsaved edit'})");
	const dirty = toolResult(await prompt("Format the dirty buffer", invoke("lsp_format", { path: at.path }), ack));
	assert.equal(dirty.isError, true);
	assert.match(JSON.stringify(dirty.result), /unsaved changes/);
	assert.equal(await remote(tabs), "1");
	assert.equal(await readFile(source, "utf8"), "🚀 renamed\n");
});

test("LSP bridge code paths", { skip: !plugin, timeout: 60000 }, async (t) => {
	const { workspace, remote, runLua } = await setup(t, plugin);
	const fixture = fileURLToPath(new URL("./lsp-fixture.mjs", import.meta.url));
	const src = join(workspace, "source.txt");
	await writeFile(src, "🚀 target\n");
	await writeFile(join(workspace, "empty.txt"), "🚀 target\n");
	await writeFile(join(workspace, "other.txt"), "🚀 target\n");
	await runLua(`vim.cmd.edit(${luaVal(src)}); vim.lsp.start({ name = 'fixture', cmd = {${luaVal(process.execPath)}, ${luaVal(fixture)}}, root_dir = vim.uv.cwd() }); assert(vim.wait(4000, function() return #vim.lsp.get_clients({bufnr=0}) == 1 end))`);

	const lspResult = async (input) => JSON.parse(await remote(`(function()
		local input = vim.json.decode(${luaVal(JSON.stringify(input))})
		local out
		local ok, syncerr = pcall(function()
			require("pi-ide.lsp").invoke(input, "owner", function(text, err) out = { text = text, err = err } end)
		end)
		if not ok then return vim.json.encode({ sync_error = tostring(syncerr and (syncerr.message or syncerr) or syncerr) }) end
		vim.wait(7000, function() return out ~= nil end)
		return vim.json.encode(out or { timeout = true })
	end)()`));

	// Synchronous validation and source-snapshot errors.
	assert.match((await lspResult({ operation: "definition", path: "rel.txt", line: 1, column: 1 })).sync_error, /Expected an absolute normalized source path/);
	assert.match((await lspResult({ operation: "definition", path: join(workspace, "unopened.txt"), line: 1, column: 1 })).sync_error, /Open the source file/);
	assert.match((await lspResult({ operation: "bogus", path: src, line: 1, column: 1 })).sync_error, /Unsupported LSP operation/);
	assert.match((await lspResult({ operation: "definition", path: src, line: 0, column: 1 })).sync_error, /1-based line/);
	assert.match((await lspResult({ operation: "definition", path: src, line: 999, column: 1 })).sync_error, /outside the current buffer/);
	assert.match((await lspResult({ operation: "definition", path: src, line: 1, column: 2 })).sync_error, /inside a UTF-8 character/);
	assert.match((await lspResult({ operation: "range_format", path: src, line: 1, column: 6, end_line: 1, end_column: 5 })).sync_error, /Range end precedes/);
	assert.match((await lspResult({ operation: "workspace_symbols", path: src, query: 123 })).sync_error, /workspace symbol query/);
	assert.match((await lspResult({ operation: "rename", path: src, line: 1, column: 6, new_name: "" })).sync_error, /valid new name/);
	assert.match((await lspResult({ operation: "stage_code_action", path: src, action_id: "999" })).sync_error, /stale or unavailable/);

	// Source-snapshot guards (dedicated buffers so no reload detaches the LSP client).
	const startSrv = (name, file, extra = "") => runLua(`vim.cmd.edit(${luaVal(file)}); vim.lsp.start({ name = ${luaVal(name)}, cmd = {${luaVal(process.execPath)}, ${luaVal(fixture)}${extra}}, root_dir = vim.uv.cwd() }); vim.wait(3000, function() return #vim.lsp.get_clients({bufnr=0}) >= 1 end)`);
	const modifiedSrc = join(workspace, "modified.txt");
	await writeFile(modifiedSrc, "🚀 target\n");
	await startSrv("m1", modifiedSrc);
	await runLua("vim.api.nvim_buf_set_lines(vim.fn.bufnr(" + luaVal(modifiedSrc) + "), 0, 1, false, {'changed'})");
	assert.match((await lspResult({ operation: "format", path: modifiedSrc, line: 1, column: 6 })).sync_error, /unsaved changes/);
	const differSrc = join(workspace, "differ.txt");
	await writeFile(differSrc, "🚀 target\n");
	await startSrv("m2", differSrc);
	await runLua("vim.api.nvim_buf_set_lines(vim.fn.bufnr(" + luaVal(differSrc) + "), 0, 1, false, {'differs'}); vim.bo[vim.fn.bufnr(" + luaVal(differSrc) + ")].modified = false");
	assert.match((await lspResult({ operation: "format", path: differSrc, line: 1, column: 6 })).sync_error, /Buffer and disk differ/);
	const latin1Src = join(workspace, "latin1.txt");
	await writeFile(latin1Src, "🚀 target\n");
	await startSrv("m3", latin1Src);
	await runLua("vim.bo[vim.fn.bufnr(" + luaVal(latin1Src) + ")].fileencoding = 'latin1'; vim.bo[vim.fn.bufnr(" + luaVal(latin1Src) + ")].modified = false");
	assert.match((await lspResult({ operation: "format", path: latin1Src, line: 1, column: 6 })).sync_error, /supports UTF-8/);

	// Deleted-on-disk source and oversized source.
	const gone = join(workspace, "gone.txt");
	await writeFile(gone, "🚀 target\n");
	await runLua(`vim.cmd.edit(${luaVal(gone)}); vim.lsp.start({ name = 'gone', cmd = {${luaVal(process.execPath)}, ${luaVal(fixture)}}, root_dir = vim.uv.cwd() }); vim.wait(3000, function() return #vim.lsp.get_clients({bufnr=0}) >= 1 end)`);
	await rm(gone);
	assert.match((await lspResult({ operation: "rename", path: gone, line: 1, column: 6, new_name: "x" })).sync_error, /regular saved file/);
	const big = join(workspace, "big.txt");
	await writeFile(big, "x".repeat(1024 * 1024 + 1) + "\n");
	await runLua(`vim.cmd.edit(${luaVal(big)}); vim.lsp.start({ name = 'big', cmd = {${luaVal(process.execPath)}, ${luaVal(fixture)}}, root_dir = vim.uv.cwd() }); vim.wait(3000, function() return #vim.lsp.get_clients({bufnr=0}) >= 1 end)`);
	assert.match((await lspResult({ operation: "rename", path: big, line: 1, column: 1, new_name: "x" })).sync_error, /at most 1 MiB/);

	// Control character in new_name (bespoke Lua to build the control byte).
	const ctrl = JSON.parse(await remote(`(function() local out; local ok, e = pcall(function() require("pi-ide.lsp").invoke({ operation = "rename", path = ${luaVal(src)}, line = 1, column = 6, new_name = "a" .. string.char(1) .. "b" }, "owner", function(t, err) out = { err = err } end) end); if not ok then return vim.json.encode({ sync_error = tostring(e and (e.message or e) or e) }) end; vim.wait(7000, function() return out ~= nil end); return vim.json.encode(out or {}) end)()`));
	assert.match(ctrl.sync_error, /valid new name/);

	// Discovery success paths.
	for (const op of ["definition", "declaration", "type_definition", "implementation", "hover", "document_highlights", "document_symbols", "completion", "signature_help", "prepare_rename", "incoming_calls", "outgoing_calls", "supertypes", "subtypes"]) {
		const r = await lspResult({ operation: op, path: src, line: 1, column: 6 });
		assert.equal(r.err, undefined, `${op}: ${JSON.stringify(r)}`);
		assert.ok(JSON.parse(r.text).result, op);
	}
	assert.ok(JSON.parse((await lspResult({ operation: "references", path: src, line: 1, column: 6 })).text).result);
	assert.ok(JSON.parse((await lspResult({ operation: "workspace_symbols", path: src, query: "foo" })).text).result);

	// Hierarchy candidates, item selection, and out-of-range index.
	const candidates = JSON.parse((await lspResult({ operation: "incoming_calls", path: src, line: 1, column: 7 })).text);
	assert.equal(candidates.result.selectionRequired, true);
	assert.equal(candidates.result.candidates.length, 2);
	assert.deepEqual(candidates.navigationTargets["/result/candidates/1/selectionRange"], { path: src, line: 1, column: 6 });
	assert.match((await lspResult({ operation: "incoming_calls", path: src, line: 1, column: 7, item: 5 })).err.message, /index is out of range/);

	// Optional targets must never evict raw ranges to fit the response cap.
	const bounded = await lspResult({ operation: "workspace_symbols", path: src, query: "bounded" });
	assert.ok(Buffer.byteLength(bounded.text) <= 48000);
	const symbols = JSON.parse(bounded.text);
	assert.equal(symbols.result.length, 115);
	assert.equal(symbols.truncated, undefined);
	assert.equal(symbols.navigationTargetsTruncated, true);
	assert.deepEqual(symbols.navigationTargets["/result/0/location/range"], { path: src, line: 1, column: 6 });

	// Empty hierarchy result.
	const empty = join(workspace, "empty.txt");
	await runLua(`vim.cmd.edit(${luaVal(empty)}); vim.lsp.start({ name = 'empty', cmd = {${luaVal(process.execPath)}, ${luaVal(fixture)}}, root_dir = vim.uv.cwd() }); vim.wait(3000, function() return #vim.lsp.get_clients({bufnr=0}) >= 1 end)`);
	assert.deepEqual(JSON.parse((await lspResult({ operation: "incoming_calls", path: empty, line: 1, column: 6 })).text).result, []);

	// Oversized discovery result is truncated rather than rejected.
	const huge = JSON.parse((await lspResult({ operation: "workspace_symbols", path: empty, query: "huge" })).text);
	assert.equal(huge.truncated, true);
	assert.ok(Array.isArray(huge.result) && huge.result.length < 3000);

	// Edit-result classification (multi-file, resource, external, empty, both, stale).
	const stage = (name) => lspResult({ operation: "rename", path: src, line: 1, column: 6, new_name: name });
	assert.equal(JSON.parse((await stage("multi")).text).result.status, "inspect_only");
	assert.match(JSON.parse((await stage("resource")).text).result.reason, /create\/delete\/move/);
	assert.match(JSON.parse((await stage("external")).text).result.reason, /outside the requested source file/);
	assert.equal(JSON.parse((await stage("empty")).text).result.status, "no_edit");
	assert.match((await stage("both")).err.message, /both changes and documentChanges/);
	assert.match((await stage("stale")).err.message, /stale document version/);
	assert.equal(JSON.parse((await stage("renamed")).text).result.status, "stage");

	// Code actions: classify, stage a direct edit, and reject a late server command.
	const ca = JSON.parse((await lspResult({ operation: "code_actions", path: src, line: 1, column: 6, end_line: 1, end_column: 8 })).text);
	const byTitle = Object.fromEntries(ca.result.actions.map((action) => [action.title, action]));
	assert.match(byTitle["Run server command"].unavailable, /commands are not executed/);
	assert.match(byTitle["Disabled fix"].unavailable, /Disabled/);
	assert.ok(byTitle["Direct edit fix"].id);
	assert.ok(byTitle["Resolve returns command"].id);
	assert.equal(JSON.parse((await lspResult({ operation: "stage_code_action", path: src, action_id: byTitle["Direct edit fix"].id })).text).result.status, "stage");
	assert.match((await lspResult({ operation: "stage_code_action", path: src, action_id: byTitle["Resolve returns command"].id })).err.message, /cannot be applied as a reviewable text edit/);

	// A server without codeAction/resolve marks resolvable actions unavailable.
	const nr = join(workspace, "noresolve.txt");
	await writeFile(nr, "🚀 target\n");
	await runLua(`vim.cmd.edit(${luaVal(nr)}); vim.lsp.start({ name = 'noresolve', cmd = {${luaVal(process.execPath)}, ${luaVal(fixture)}, '--no-resolve'}, root_dir = vim.uv.cwd() }); vim.wait(3000, function() return #vim.lsp.get_clients({bufnr=0}) >= 1 end)`);
	const ca2 = JSON.parse((await lspResult({ operation: "code_actions", path: nr, line: 1, column: 6, end_line: 1, end_column: 8 })).text);
	assert.match(ca2.result.actions.find((action) => action.title === "Resolve suggested fix").unavailable, /No reviewable edit/);
	assert.ok(ca2.result.actions.find((action) => action.title === "Direct edit fix").id);

	// Multiple attached servers require explicit selection.
	await runLua(`vim.cmd.edit(${luaVal(src)}); vim.lsp.start({ name = 'minimal', cmd = {${luaVal(process.execPath)}, ${luaVal(fixture)}, '--minimal'}, root_dir = vim.uv.cwd() }); assert(vim.wait(4000, function() return #vim.lsp.get_clients({bufnr=0}) == 2 end))`);
	const fullId = Number(await remote("vim.lsp.get_clients({bufnr=0, name='fixture'})[1].id"));
	const minId = Number(await remote("vim.lsp.get_clients({bufnr=0, name='minimal'})[1].id"));
	assert.match((await lspResult({ operation: "definition", path: src, line: 1, column: 6 })).sync_error, /Multiple servers support/);
	assert.equal(JSON.parse((await lspResult({ operation: "definition", path: src, line: 1, column: 6, server_id: fullId })).text).server.id, fullId);
	assert.match((await lspResult({ operation: "definition", path: src, line: 1, column: 6, server_id: 999999 })).sync_error, /is not attached or does not support/);
	assert.match((await lspResult({ operation: "references", path: src, line: 1, column: 6, server_id: minId })).sync_error, /does not support textDocument\/references/);
	const servers = JSON.parse((await lspResult({ operation: "servers", path: src })).text);
	assert.ok(servers.result.length >= 2);

	// Timeout on a never-answering server.
	const hang = await lspResult({ operation: "rename", path: src, line: 1, column: 6, new_name: "hang" });
	assert.equal(hang.err.message, "Language-server request timed out");
	payload("timeout", hang.err.data);
	assert.equal(hang.err.data.reason, "timeout");
	assert.equal(hang.err.data.retryable, true);
	assert.equal(hang.err.data.server.readiness, "unknown");

	// Buffer changed during a slow request.
	const slow = JSON.parse(await remote(`(function()
		local input = vim.json.decode(${luaVal(JSON.stringify({ operation: "rename", path: src, line: 1, column: 6, new_name: "slow" }))})
		local out
		pcall(function()
			require("pi-ide.lsp").invoke(input, "owner", function(text, err) out = { text = text, err = err } end)
		end)
		vim.defer_fn(function() vim.api.nvim_buf_set_lines(vim.fn.bufnr(input.path), 0, 1, false, {'mutated'}) end, 300)
		vim.wait(7000, function() return out ~= nil end)
		return vim.json.encode(out or { timeout = true })
	end)()`));
	assert.match(slow.err.message, /buffer changed during the language-server request/);
});
