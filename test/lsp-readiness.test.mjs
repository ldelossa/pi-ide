import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { setup, plugin, tabs, ack, invoke, luaVal, connectIde } from "./helpers/environment.mjs";
import { waitTool } from "./helpers/lsp.mjs";

test("LSP wait is bounded, cancellable and never switches clients or retries queries", async () => {
	let calls = 0;
	let servers = [{ id: 1, name: "first" }];
	const wait = waitTool({ isConnected: () => true, supportsTool: () => true,
		async callTool(name, args) {
			calls++;
			assert.equal(name, "lspRequest");
			assert.equal(args.operation, "servers");
			return { content: [{ text: JSON.stringify({ result: servers }) }] };
		} });
	const args = { path: "test.rs" };
	assert.equal((await wait(args)).status, "unknown"); // older bridge
	await assert.rejects(wait({ ...args, timeout_ms: 30001 }), /timeout_ms/);
	servers[0].readiness = "initializing";
	const abort = new AbortController();
	await assert.rejects(wait(args, abort.signal, () => abort.abort()), { name: "AbortError" });
	assert.equal(calls, 2);
	assert.equal((await wait({ ...args, timeout_ms: 40 })).status, "timeout");
	const next = { id: 2, name: "second", readiness: "ready" };
	await assert.rejects(wait(args, undefined, () => { servers = [next]; }), /not attached/);
	servers.push({ id: 3, name: "third", readiness: "indexing" });
	await assert.rejects(wait(args), /Multiple attached/);
	assert.equal((await wait({ ...args, server_id: 2 })).status, "ready");
});

test("Pi observes startup, indexing, retryable results and explicit readiness without staging or replaying", { skip: !plugin, timeout: 15000 }, async (t) => {
	const { workspace, lockDir, remote, runLua, prompt, toolResult } = await setup(t, plugin);
	const path = join(workspace, "indexing.txt");
	const fixture = fileURLToPath(new URL("./lsp-fixture.mjs", import.meta.url));
	await writeFile(path, "🚀 target\n");
	await runLua(`vim.cmd.edit(${luaVal(path)})
		local id = vim.lsp.start({ name = 'index-fixture', cmd = {${luaVal(process.execPath)}, ${luaVal(fixture)}, '--indexing'},
			root_dir = vim.uv.cwd(), handlers = { ['experimental/serverStatus'] = require('pi-ide.readiness').server_status } })
		local lsp = require('pi-ide.lsp')
		lsp.invoke({operation='servers', path=${luaVal(path)}}, 'probe', function(text)
			local server = vim.json.decode(text).result[1]
			assert(server.readiness == 'initializing' and #server.operations == 0)
		end)
		lsp.invoke({operation='references', path=${luaVal(path)}, line=1, column=6}, 'probe', function(text)
			assert(vim.json.decode(text).retryable)
		end)
		assert(vim.wait(3000, function() return require('pi-ide.readiness').describe(vim.lsp.get_client_by_id(id)).readiness == 'indexing' end))`);
	const query = async (tool, args = {}) => {
		const records = await prompt(tool, invoke(tool, { path, ...args }), ack);
		const end = toolResult(records);
		assert.equal(end?.isError, false, JSON.stringify(end));
		return JSON.parse(end.result.content[0].text);
	};
	const ide = await connectIde(t, lockDir);
	const controller = new AbortController();
	const probe = waitTool(ide)({ path }, controller.signal);
	controller.abort();
	await assert.rejects(probe, { name: "AbortError" });
	assert.equal((await waitTool(ide)({ path, timeout_ms: 80 })).status, "timeout");
	const at = { line: 1, column: 6 };
	const [server] = (await query("lsp_servers")).result;
	assert.equal(server.readiness, "indexing");
	const empty = await query("lsp_references", { ...at, include_declaration: false });
	assert.deepEqual(empty.result, []);
	assert.equal(empty.retryable, true);
	assert.match((await query("lsp_references", at)).message, /No references/);
	assert.equal((await query("lsp_rename", { ...at, new_name: "unsafe" })).retryable, true);
	assert.equal((await query("lsp_wait_ready", { timeout_ms: 80 })).status, "timeout");
	const trigger = (queryText) => query("lsp_workspace_symbols", { query: queryText });
	await trigger("finishSoon");
	const records = await prompt("Wait once", invoke("lsp_wait_ready", { path, server_id: server.id }), ack);
	assert.match(JSON.stringify(toolResult(records, "tool_execution_update")), /index-fixture: indexing/);
	assert.equal(JSON.parse(toolResult(records).result.content[0].text).status, "ready");
	const refs = await query("lsp_references", at);
	assert.equal(refs.retryable, undefined);
	assert.equal(refs.result.length, 1);
	await trigger("tasks");
	assert.equal((await query("lsp_servers")).result[0].progress, "Indexing dependencies");
	await trigger("endIndex");
	assert.equal((await query("lsp_wait_ready")).status, "ready");
	const race = await query("lsp_rename", { ...at, new_name: "race" });
	assert.equal(race.retryable, true);
	assert.equal(race.result, null);
	assert.equal(race.server.readiness, "indexing");
	assert.equal(await remote(tabs), "1");
	assert.equal(await readFile(path, "utf8"), "🚀 target\n");
});
