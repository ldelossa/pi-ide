import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { input, payload } from "./helpers/contracts.mjs";
import { ack, invoke, luaVal, plugin, setup } from "./helpers/environment.mjs";

const fixture = fileURLToPath(new URL("./lsp-fixture.mjs", import.meta.url));

for (const encoding of ["utf-8", "utf-16", "utf-32"]) {
	test(`LSP ${encoding} results navigate to the exact symbol in dirty and unopened files`, { skip: !plugin, timeout: 20000 }, async (t) => {
		const { workspace, remote, runLua, prompt, requests, toolResult } = await setup(t, plugin, {
			"pi-ide": { revealFile: "auto", walkthroughNotes: "chat" },
		});
		const path = join(workspace, "source.c"), target = join(workspace, "target λ.c");
		await writeFile(path, "nonmatching disk text\n");
		await writeFile(join(workspace, "bad.c"), Buffer.from([0xff, 32, 32, 32, 32, 32, 32]));
		await writeFile(target, "\ufefffirst\r\nα🚀 target\r\n");
		await writeFile(join(workspace, "big.c"), "x".repeat(1024 * 1024) + "\nα🚀 target\n");
		await runLua(`vim.cmd.edit(${luaVal(path)})
			vim.api.nvim_buf_set_lines(0,0,1,false,{'🚀 target'})
			assert(vim.lsp.start({name='nav',cmd=${luaVal([process.execPath, fixture, "--" + encoding])},root_dir=vim.uv.cwd()}))
			assert(vim.wait(4000,function() return #vim.lsp.get_clients({bufnr=0}) == 1 end))`);
		const source = { path, line: 1, column: 6 };
		const destination = { path: target, line: 2, column: 8 };
		const tool = async (name, args) => {
			const end = toolResult(await prompt(name, invoke(name, args), ack));
			assert.equal(end?.isError, false, JSON.stringify(end));
			return end.result.content[0].text;
		};
		const query = async (name, args = source) => {
			const text = await tool("lsp_" + name, args);
			const response = payload("lspRequest", JSON.parse(text));
			assert.equal(response.positionEncoding, encoding);
			for (const value of Object.values(response.navigationTargets ?? {})) input("revealFile", value);
			return response;
		};
		const definition = await query("definition");
		assert.match(JSON.stringify(requests.at(-1).messages[0]), /navigationTargets/);
		const link = definition.navigationTargets["/result/0/targetSelectionRange"];
		assert.deepEqual(link, destination);
		assert.equal(definition.result[0].targetSelectionRange.start.character, { "utf-8": 7, "utf-16": 4, "utf-32": 3 }[encoding]);
		assert.deepEqual((await query("declaration")).navigationTargets["/result/range"], source);
		const refs = (await query("references")).navigationTargets;
		assert.deepEqual(refs["/result/0/range"], source);
		assert.deepEqual(refs["/result/1/range"], destination);
		// Offset 1 is inside the rocket in UTF-8/16, but just past it in UTF-32.
		assert.deepEqual(refs["/result/2/range"], { path, line: 1, ...(encoding === "utf-32" ? { column: 5 } : {}) });
		assert.deepEqual(refs["/result/3/range"], { path, line: 1 });
		assert.equal(refs["/result/4/range"], undefined);
		assert.equal(refs["/result/5/range"], undefined);
		assert.deepEqual(refs["/result/6/range"], { path: join(workspace, "missing.c"), line: 1 });
		assert.deepEqual(refs["/result/7/range"], { path: join(workspace, "big.c"), line: 2 });
		assert.equal(refs["/result/8/range"], undefined);
		assert.equal(refs["/result/9/range"], undefined);
		assert.deepEqual(refs["/result/10/range"], { path: join(workspace, "bad.c"), line: 1 });
		assert.deepEqual((await query("document_highlights")).navigationTargets["/result/0/range"], source);
		assert.deepEqual((await query("document_symbols", { path })).navigationTargets["/result/0/children/0/selectionRange"], source);
		assert.deepEqual((await query("workspace_symbols", { path, query: "target" })).navigationTargets["/result/0/location/range"], source);
		assert.deepEqual((await query("supertypes")).navigationTargets["/result/0/selectionRange"], source);
		assert.deepEqual((await query("prepare_rename")).navigationTargets["/result/range"], source);
		const incoming = (await query("incoming_calls")).navigationTargets;
		assert.deepEqual(incoming["/result/0/from/selectionRange"], destination);
		assert.deepEqual(incoming["/result/0/fromRanges/0"], destination);
		const outgoing = (await query("outgoing_calls")).navigationTargets;
		assert.deepEqual(outgoing["/result/0/to/selectionRange"], destination);
		assert.deepEqual(outgoing["/result/0/fromRanges/0"], source);
		assert.equal(await remote(`vim.fn.bufexists(${luaVal(target)})`), "0");
		assert.equal(await remote("vim.fn.expand('%:p')"), path);
		assert.equal(await remote("vim.fn.col('.')"), "1");

		const landed = async (expected) => {
			assert.equal(await remote("vim.fn.expand('%:p')"), expected.path);
			assert.equal(await remote("vim.fn.line('.')"), String(expected.line));
			assert.equal(await remote("vim.fn.col('.')"), String(expected.column));
			assert.equal(await remote("vim.fn.expand('<cword>')"), "target");
		};
		await tool("reveal_file", link);
		await landed(destination);
		await tool("start_walkthrough", { title: "Follow symbol", stops: [
			{ ...refs["/result/0/range"], note: "Call" }, { ...link, note: "Definition" },
		] });
		await landed(source);
		await tool("navigate_walkthrough", { action: "next" });
		await landed(destination);
	});
}
