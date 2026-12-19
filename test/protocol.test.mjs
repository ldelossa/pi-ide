import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { registerLspTools } from "../lsp-tools.ts";
import { connectIde, luaVal, plugin, setup } from "./helpers/environment.mjs";
import { constraints, decode, input, payload, tools } from "./helpers/contracts.mjs";

test("protocol rejects drift in input fields, marker tuples, review decisions and LSP edits", () => {
	assert.throws(() => input("revealFile", { path: "/a", line: 0 }), /line/);
	assert.throws(() => input("lspRequest", { path: "/a", operation: "wait_ready" }), /operation/);
	assert.throws(() => input("lspRequest", { path: "/a", operation: "servers", command: "oops" }), /additional/);
	assert.throws(() => payload("getReviewDraft", ["DIFF_DRAFT", "text"]), /getReviewDraft/);
	assert.throws(() => payload("review_resolved", { tab_name: "x", status: "FILE_SAVED" }), /text/);
	assert.throws(() => payload("editResult", { status: "stage", path: "/a", edits: [] }), /sha256/);
	assert.throws(() => payload("server", { id: 1, name: "x", readiness: "online" }), /readiness/);
	assert.throws(() => payload("readEditorBuffer", { path: "/a", text: "x" }), /revision/);
	payload("selection_changed", { cleared: true });
	payload("openReview", ["DIFF_OPENED"]);
	payload("updateDiff", ["DIFF_UPDATED"]);
});

test("post-save refresh skips newer changes and never accepts a different disk write", { skip: !plugin }, async (t) => {
	const { workspace, lockDir, runLua } = await setup(t, plugin, undefined, { editorOnly: true });
	const ide = await connectIde(t, lockDir);
	const call = async (name, args) => decode(name, await ide.callTool(name, input(name, args), 2500));
	for (const dirty of [false, true]) {
		const path = join(workspace, String(dirty));
		const tab = { tab_name: "review-" + dirty };
		await writeFile(path, "base\n");
		await runLua("vim.o.autoread=false; vim.cmd.edit(" + luaVal(path) + "); original=vim.api.nvim_get_current_buf()");
		await call("openReview", { ...tab, old_file_path: path, new_file_path: path, old_file_contents: "base\n",
			new_file_contents: "approved\n", refresh_after_save: true });
		await runLua("vim.cmd.write()");
		if (dirty) await runLua('vim.api.nvim_buf_set_lines(original,0,1,false,{"still editing"})');
		await writeFile(path, dirty ? "approved\n" : "unrelated write\n");
		assert.deepEqual(await call("refreshReview", tab), ["REVIEW_REFRESH_SKIPPED"]);
		const live = await call("readEditorBuffer", { path });
		assert.equal(live.text, dirty ? "still editing\n" : "base\n");
		assert.equal(live.modified, dirty);
	}
});

test("every Pi LSP tool emits contracted editor arguments; waiting only requests discovery", async () => {
	const registered = [];
	const operations = new Set();
	const server = { id: 1, name: "fixture", operations: [], readiness: "unknown" };
	const client = {
		isConnected: () => true, supportsTool: (name) => name === "lspRequest",
		async callTool(name, args) {
			assert.equal(name, "lspRequest");
			input(name, args);
			assert.equal(args.path, resolve("contract.txt"));
			operations.add(args.operation);
			const reply = args.operation === "servers" ? { result: [server] }
				: { server, positionEncoding: "utf-16", result: { status: "no_edit" } };
			return { content: [{ type: "text", text: JSON.stringify(payload(name, reply)) }] };
		},
	};
	registerLspTools({ registerTool: (tool) => registered.push(tool) }, null, () => client);
	const sample = { path: "contract.txt", new_name: "other", query: "symbol", include_declaration: true, action_id: "a" };
	for (const tool of registered) {
		const args = Object.fromEntries(Object.keys(tool.parameters.properties).map((key) => [key, sample[key] ?? 1]));
		if (tool.name === "lsp_wait_ready") args.timeout_ms = 1000;
		await tool.execute("contract", args, undefined, undefined, { cwd: process.cwd() });
	}
	assert.deepEqual([...operations].sort(), tools.lspRequest.properties.operation.enum);
	assert.equal(registered.length, operations.size + 1);
});

test("reference Neovim advertises the contract and exchanges conforming results and notifications", { skip: !plugin, timeout: 20000 }, async (t) => {
	const { workspace, lockDir, remote, runLua } = await setup(t, plugin, undefined, { editorOnly: true });
	const ide = await connectIde(t, lockDir);
	const advertised = await ide.request("tools/list", {}, 2000);
	const schemas = Object.fromEntries(advertised.tools.map(({ name, inputSchema }) => [name, inputSchema]));
	assert.deepEqual(constraints(schemas), constraints(tools));
	const events = [];
	ide.onNotification = (method, params) => events.push({ method, params });
	const exercised = new Set();
	async function call(name, args) {
		exercised.add(name);
		return decode(name, await ide.callTool(name, input(name, args), 6500));
	}
	assert.deepEqual(await call("codeReview", { action: "status" }), { ended: true });
	const path = join(workspace, "contract.txt");
	const source = "🚀 target\n";
	await writeFile(path, source);
	// getOpenEditorTabs reports listed buffers, not unlisted reveal targets.
	await runLua(`vim.cmd.edit(${luaVal(path)})`);
	await call("revealFile", { path, line: 1 });
	await runLua("require('pi-ide.selection').update()");
	assert.deepEqual(await call("getDiagnostics", {}), {});
	await runLua(`vim.diagnostic.set(vim.api.nvim_create_namespace('fixture'), 0, {{ lnum = 0, col = 0, message = 'example', severity = 2 }})`);
	assert.equal(Object.values(await call("getDiagnostics", {}))[0][0].message, "example");
	assert.ok((await call("getOpenEditorTabs", {})).some((tab) => tab.isActive));
	assert.equal((await call("readEditorBuffer", { path })).text, source);
	await call("startWalkthrough", { id: "tour", title: "Example", show_notes: false, stops: [{ path, line: 1, note: "First" }] });
	assert.deepEqual(await call("navigateWalkthrough", { action: "next" }), ["WALKTHROUGH_BOUNDARY"]);
	await runLua("vim.cmd('PiWalk explain')");
	await call("navigateWalkthrough", { action: "end" });
	assert.deepEqual(events.filter(e => e.method === "walkthrough_explain").map(e => e.params), [{ id: "tour", index: 1 }]);
	const fixture = fileURLToPath(new URL("./lsp-fixture.mjs", import.meta.url));
	await runLua(`vim.lsp.start({name='contract', cmd=${luaVal([process.execPath, fixture])}, root_dir=vim.uv.cwd()}); assert(vim.wait(4000,function() return #vim.lsp.get_clients({bufnr=0}) == 1 end))`);
	const servers = await call("lspRequest", { path, operation: "servers" });
	assert.ok(servers.result[0].operations.includes("rename"));
	for (const new_name of ["renamed", "multi", "empty"]) {
		const reply = await call("lspRequest", { operation: "rename", path, line: 1, column: 6, new_name });
		payload("editResult", reply.result);
	}
	const tab = { tab_name: "diff" };
	const diff = { ...tab, old_file_path: path, new_file_path: path, new_file_contents: "proposal\n" };
	const [, revision] = await call("openReview", { ...diff, old_file_contents: source, refresh_after_save: true });
	assert.deepEqual(await call("getReviewDraft", tab), ["DIFF_DRAFT", revision, "proposal\n"]);
	const update = { ...tab, new_file_contents: "revision\n", expected_revision: revision };
	assert.equal((await call("updateDiff", update))[0], "DIFF_UPDATED");
	assert.equal((await call("updateDiff", update))[0], "DIFF_STALE");
	await runLua("vim.cmd.write()");
	// Simulate Pi's successful write after the editor decision.
	await writeFile(path, "revision\n");
	const other = await connectIde(t, lockDir);
	await assert.rejects(other.callTool("refreshReview", tab, 1000), /No accepted review/);
	assert.deepEqual(await call("refreshReview", tab), ["REVIEW_REFRESHED"]);
	assert.equal((await call("readEditorBuffer", { path })).text, "revision\n");
	await assert.rejects(call("refreshReview", tab), /No accepted review/);
	const classic = call("openDiff", { ...diff, tab_name: "classic" });
	assert.equal(await remote("vim.wait(2000, function() return #vim.api.nvim_list_tabpages() == 2 end)"), "true");
	await runLua("vim.cmd.tabclose()");
	assert.deepEqual(await classic, ["DIFF_REJECTED", "classic"]);
	await call("close_tab", tab);
	assert.deepEqual([...exercised].sort(), Object.keys(tools).sort());
	for (const { method, params } of events) payload(method, params);
	assert.ok(events.some(({ method }) => method === "selection_changed"));
	assert.ok(events.some(({ method, params }) => method === "review_resolved" && params.text === "revision\n"));
	assert.deepEqual(events.filter(({ method }) => method === "walkthrough_changed").map(({ params }) => params.ended ?? false), [false, true]);
});
