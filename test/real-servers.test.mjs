import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { applyLspTextEdits } from "../lsp-tools.ts";
import { setup, plugin, luaVal, which, connectIde } from "./helpers/environment.mjs";
import { waitTool } from "./helpers/lsp.mjs";

// 1-based line and 1-based UTF-8 byte column of the first occurrence of `needle`.
const posOf = (content, needle) => {
	const idx = content.indexOf(needle);
	if (idx === -1) throw new Error(`needle not found: ${needle}`);
	const before = content.slice(0, idx);
	const line = before.split("\n").length;
	const lastNl = before.lastIndexOf("\n");
	return { line, column: Buffer.byteLength(before.slice(lastNl + 1), "utf8") + 1 };
};

test("real language servers", { skip: !plugin, timeout: 180000 }, async (t) => {
	const { workspace, lockDir, runLua } = await setup(t, plugin, undefined, { editorOnly: true });
	const ide = await connectIde(t, lockDir);
	const wait = waitTool(ide);

	const GO = "package main\n\nimport \"fmt\"\n\n// 🚀 greet returns a greeting.\nfunc greet(name string) string {\n\treturn fmt.Sprintf(\"Hi %s\", name)\n}\n\nfunc main() {\n\tgreet(\"world\")\n}\n";
	const RUST = "// 🚀 greet returns a greeting.\nfn greet(name: &str) -> String {\n    format!(\"Hi {name}\")\n}\n\nfn main() {\n    greet(\"world\");\n}\n";
	const C = "#include <stdio.h>\n\n// 🚀 greet returns a greeting.\nstatic int greet(const char *name) {\n    return printf(\"Hi %s\\n\", name);\n}\n\nint main(void) {\n    greet(\"world\");\n    return 0;\n}\n";
	const PY = "# 🚀 greet returns a greeting.\ndef greet(name: str) -> str:\n    return f\"Hi {name}\"\n\n\ndef main() -> None:\n    greet(\"world\")\n";
	const TS = "// 🚀 greet returns a greeting.\nfunction greet(name: string): string {\n  return `Hi ${name}`;\n}\n\ngreet(\"world\");\n";
	const LUA = "-- 🚀 greet returns a greeting.\nlocal function greet(name)\n  return \"Hi \" .. name\nend\n\ngreet(\"world\")\n";
	const SH = "#!/usr/bin/env bash\n# 🚀 greet returns a greeting.\ngreet() {\n  echo \"Hi $1\"\n}\n\ngreet \"world\"\n";

	const servers = [
		{ name: "gopls", cmd: ["gopls"], root: "go", file: "go/main.go", usage: 'greet("world")', files: { "go/go.mod": "module example.com/test\n\ngo 1.21\n", "go/main.go": GO } },
		{ name: "rust-analyzer", cmd: ["rust-analyzer"], root: "rust", file: "rust/src/main.rs", usage: 'greet("world")', files: { "rust/Cargo.toml": "[package]\nname = \"lsptest\"\nversion = \"0.1.0\"\nedition = \"2021\"\n", "rust/src/main.rs": RUST } },
		{ name: "clangd", cmd: ["clangd"], root: "c", file: "c/main.c", usage: 'greet("world")', files: { "c/main.c": C } },
		{ name: "pyright", cmd: ["pyright-langserver", "--stdio"], root: "py", file: "py/main.py", usage: 'greet("world")', files: { "py/main.py": PY } },
		{ name: "typescript-language-server", cmd: ["typescript-language-server", "--stdio"], root: "ts", file: "ts/main.ts", usage: 'greet("world")', files: { "ts/package.json": "{}\n", "ts/tsconfig.json": "{\"compilerOptions\": {\"target\": \"ES2020\"}}\n", "ts/main.ts": TS } },
		{ name: "lua-language-server", cmd: ["lua-language-server"], root: "lua", file: "lua/main.lua", usage: 'greet("world")', files: { "lua/main.lua": LUA } },
		{ name: "bash-language-server", cmd: ["bash-language-server", "start"], root: "sh", file: "sh/main.sh", usage: 'greet "world"', files: { "sh/main.sh": SH } },
	];

	for (const srv of servers) await t.test(srv.name, async (sub) => {
		const binary = await which(srv.cmd[0]);
		if (!binary) return sub.skip("binary not found");
		for (const [rel, content] of Object.entries(srv.files)) {
			await mkdir(join(workspace, dirname(rel)), { recursive: true });
			await writeFile(join(workspace, rel), content);
		}
		const path = join(workspace, srv.file);
		const source = srv.files[srv.file];
		const pos = posOf(source, srv.usage);
		const rust = srv.name === "rust-analyzer";
		// Pyright 1.1.407 hangs here with Neovim's multi-root capability.
		// Exercise this single-root fixture without advertising it. Never change user clients.
		const config = rust ? `
			capabilities = { experimental = { serverStatusNotification = true } },
			handlers = { ['experimental/serverStatus'] = require('pi-ide.readiness').server_status },`
			: srv.name === "pyright" ? "capabilities = { workspace = { workspaceFolders = false } }," : "";
		await runLua(`vim.cmd.edit(${luaVal(path)})
			vim.bo.filetype = assert(vim.filetype.match({ buf = 0 }))
			local root = ${luaVal(join(workspace, srv.root))}
			assert(vim.lsp.start({ name = ${luaVal(srv.name)}, cmd = ${luaVal([binary, ...srv.cmd.slice(1)])},
				root_dir = root, cmd_cwd = root, ${config} }))`);
		const request = async (operation, args = {}) => {
			const reply = await ide.callTool("lspRequest", { operation, path, ...args }, 6500);
			return JSON.parse(reply.content[0].text);
		};
		const updates = new Set();
		const observe = async () => {
			const state = await wait({ path, timeout_ms: 15000 }, undefined, (event) => updates.add(event.content[0].text));
			assert.notEqual(state.status, "timeout", JSON.stringify(state));
			return state.status;
		};
		const readiness = await observe();
		const [server] = (await request("servers")).result;
		assert.equal(server.name, srv.name);
		if (rust) assert.equal(readiness, "ready", "rust-analyzer must report quiescence");
		assert.ok(server.operations.includes("definition"));
		sub.diagnostic(`${[...updates, readiness].join(" -> ")}`);
		// One explicit recovery after a cold start. Never replay a staged result.
		const query = async (operation, args) => {
			const reply = await request(operation, args);
			if (!reply.retryable) return reply;
			await observe();
			return request(operation, args);
		};
		const definition = await query("definition", pos);
		assert.ok(["utf-8", "utf-16", "utf-32"].includes(definition.positionEncoding));
		const location = Array.isArray(definition.result) ? definition.result[0] : definition.result;
		assert.ok(location?.uri || location?.targetUri, JSON.stringify(definition));
		const range = location.targetSelectionRange ?? location.targetRange ?? location.range;
		const [target] = Object.values(definition.navigationTargets ?? {});
		assert.equal(target?.path, path, JSON.stringify(definition));
		assert.equal(target.line, range.start.line + 1);
		assert.equal(target.column, range.start.character + 1); // These particular definitions start on ASCII-only lines.
		const refs = await query("references", pos);
		assert.ok(refs.result?.length >= 1, JSON.stringify(refs));
		assert.ok(refs.navigationTargets?.["/result/0/range"]?.column, JSON.stringify(refs));
		const symbols = await query("document_symbols");
		assert.ok(symbols.result?.some((symbol) => symbol.name.includes("greet")), JSON.stringify(symbols));
		const rename = await query("rename", { ...pos, new_name: "renamedSym" });
		assert.equal(rename.result?.status, "stage", JSON.stringify(rename));
		assert.equal(rename.result.sha256, createHash("sha256").update(source).digest("hex"));
		const proposal = applyLspTextEdits(source, rename.result.edits, rename.positionEncoding);
		assert.ok(proposal.includes(srv.usage.replace("greet", "renamedSym")), proposal);
		assert.ok(proposal.match(/renamedSym/g).length >= 2);
		assert.equal(await readFile(path, "utf8"), source);
		sub.diagnostic(`${definition.positionEncoding}, ${refs.result.length} references, ${rename.result.edits.length} edits`);
	});
});
