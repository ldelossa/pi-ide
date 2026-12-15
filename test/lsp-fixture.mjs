// Deterministic stdio LSP server for headless Neovim integration tests.
//
// Optional argv[2] modes:
//   --no-resolve   codeActionProvider without resolveProvider
//   --minimal      only a small subset of capabilities (for server-selection tests)
//   --utf-8 / --utf-16 / --utf-32  Unicode navigation fixture with cross-file links
//   --indexing     expose controllable serverStatus and work-done notifications
//
// Trigger behaviors are driven by request parameters (new_name / query / URI
// suffix) so tests can reach error and edge-case paths deterministically.
let buffer = Buffer.alloc(0);
const mode = (process.argv[2] || "full").replace(/^--/, "");
const navigation = mode.startsWith("utf-");
let sourceUri;
const span = (line, character) => ({ start: { line, character }, end: { line, character: character + 6 } });

const URI = (p) => new URL(p, "file:///").href;

function send(msg) {
	const data = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...msg }));
	process.stdout.write(`Content-Length: ${data.length}\r\n\r\n`);
	process.stdout.write(data);
}

let indexing = mode === "indexing";
function status(busy) {
	indexing = busy;
	send({ method: "experimental/serverStatus", params: { health: "ok", quiescent: !busy } });
}
function progress(token, kind, title) {
	send({ method: "$/progress", params: { token, value: { kind, title } } });
}

function handle({ id, method, params }) {
	if (method === "exit") process.exit(0);
	if (method === "initialized" && indexing) status(true);
	if (id === undefined) return;

	if (params?.textDocument?.uri) sourceUri = params.textDocument.uri;
	const uri = params?.textDocument?.uri ?? sourceUri;
	// "🚀 target" in the source and "α🚀 target" in the other file.
	const range = span(0, ({ "utf-8": 5, "utf-32": 2 })[mode] ?? 3);
	const destination = span(1, ({ "utf-8": 7, "utf-32": 3 })[mode] ?? 4);
	const targetUri = navigation && uri ? new URL("target λ.c", uri).href : undefined;
	const node = { name: "target", kind: 12, uri, range, selectionRange: range };
	const edits = (newText) => [{ range, newText }];

	const respond = (result) => send({ id, result });
	const throwErr = (message) => send({ id, error: { code: -32602, message } });

	const supported = (m) => {
		if (mode === "minimal") return m === "textDocument/definition" || m === "textDocument/hover";
		return true;
	};

	switch (method) {
		case "initialize":
			respond({
				capabilities: {
					positionEncoding: navigation ? mode : "utf-16", textDocumentSync: 1,
					definitionProvider: supported("textDocument/definition"),
					declarationProvider: supported("textDocument/declaration"),
					typeDefinitionProvider: supported("textDocument/typeDefinition"),
					implementationProvider: supported("textDocument/implementation"),
					referencesProvider: supported("textDocument/references"),
					hoverProvider: supported("textDocument/hover"),
					documentHighlightProvider: supported("textDocument/documentHighlight"),
					documentSymbolProvider: supported("textDocument/documentSymbol"),
					workspaceSymbolProvider: supported("workspace/symbol"),
					callHierarchyProvider: supported("textDocument/prepareCallHierarchy"),
					typeHierarchyProvider: supported("textDocument/prepareTypeHierarchy"),
					completionProvider: supported("textDocument/completion") ? {} : undefined,
					signatureHelpProvider: supported("textDocument/signatureHelp") ? {} : undefined,
					renameProvider: supported("textDocument/rename") ? { prepareProvider: true } : undefined,
					codeActionProvider: supported("textDocument/codeAction")
						? (mode === "no-resolve" ? true : { resolveProvider: true })
						: undefined,
					documentFormattingProvider: supported("textDocument/formatting"),
					documentRangeFormattingProvider: supported("textDocument/rangeFormatting"),
				},
			});
			break;
		case "textDocument/definition":
		case "textDocument/declaration":
		case "textDocument/typeDefinition":
			if (params.position.line !== 0 || params.position.character !== range.start.character) throwErr(`bad request position ${params.position.character}`);
			else if (navigation && method === "textDocument/definition") respond([{
				targetUri, targetRange: { start: { line: 0, character: 0 }, end: destination.end }, targetSelectionRange: destination,
			}]);
			else respond({ uri, range });
			break;
		case "textDocument/references":
			if (indexing && params.context.includeDeclaration) throwErr("No references found at position");
			else if (navigation) respond([
				{ uri, range }, { uri: targetUri, range: destination }, { uri, range: span(0, 1) },
				{ uri, range: span(0, 99) }, { uri: "untitled:virtual", range }, { uri: "file://other-host/test", range },
				{ uri: new URL("missing.c", uri).href, range }, { uri: new URL("big.c", uri).href, range: destination },
				{ uri: new URL("bad%FF.c", uri).href, range }, { uri: new URL("bad%ED%A0%80.c", uri).href, range },
				{ uri: new URL("bad.c", uri).href, range },
			]);
			else respond(indexing ? [] : [{ uri, range }]);
			break;
		case "textDocument/implementation": respond([{ uri, range }]); break;
		case "textDocument/documentHighlight":
			respond([{ range }]);
			break;
		case "textDocument/hover": respond({ contents: "hover fixture" }); break;
		case "textDocument/documentSymbol":
			respond([{ name: "sym", kind: 12, range, selectionRange: range,
				...(navigation ? { children: [{ name: "child", kind: 12, range, selectionRange: range }] } : {}) }]);
			break;
		case "workspace/symbol":
			if (mode === "indexing") {
				if (params.query === "finishSoon") setTimeout(() => status(false), 700);
				if (params.query === "tasks") {
					progress(1, "begin", "Indexing dependencies");
					progress(2, "begin", "Formatting");
				}
				if (params.query === "endIndex") progress(1, "end");
			}
			if (typeof params.query !== "string") throwErr("missing query");
			else if (params.query === "bounded") {
				// Keep the raw result size stable across different TMPDIR lengths.
				const name = "s".repeat(Math.max(1, 240 - Buffer.byteLength(uri)));
				respond(Array.from({ length: 115 }, () => ({ name, kind: 12, location: { uri, range } })));
			}
			else if (params.query === "many") respond(Array.from({ length: 50 }, (_, i) => ({ name: `ws${i}`, kind: 12, location: { uri, range } })));
			else if (params.query === "huge") respond(Array.from({ length: 3000 }, (_, i) => ({ name: `symbol-number-${i}-with-a-fairly-long-name`, kind: 12, location: { uri, range } })));
			else respond([{ name: params.query, kind: 12, location: { uri, range } }]);
			break;
		case "textDocument/prepareCallHierarchy":
		case "textDocument/prepareTypeHierarchy":
			if (uri.endsWith("empty.txt")) respond([]);
			else respond(params.position.character === 4 ? [node, { ...node, name: "second" }] : [node]);
			break;
		case "callHierarchy/incomingCalls":
			respond([{ from: { ...params.item, name: "caller", ...(navigation ? { uri: targetUri, selectionRange: destination } : {}) },
				fromRanges: [navigation ? destination : range] }]);
			break;
		case "callHierarchy/outgoingCalls":
			respond([{ to: { ...params.item, name: "callee", ...(navigation ? { uri: targetUri, selectionRange: destination } : {}) },
				fromRanges: [range] }]);
			break;
		case "typeHierarchy/supertypes":
			respond([{ ...params.item, name: "parent" }]);
			break;
		case "typeHierarchy/subtypes":
			respond([{ ...params.item, name: "child" }]);
			break;
		case "textDocument/completion":
			respond({ isIncomplete: false, items: [{ label: "item1" }] });
			break;
		case "textDocument/signatureHelp":
			respond({ signatures: [{ label: "sig()" }], activeSignature: 0, activeParameter: 0 });
			break;
		case "textDocument/prepareRename":
			respond({ range, placeholder: "target" });
			break;
		case "textDocument/rename": {
			const name = params.newName;
			const other = URI("other.txt");
			if (mode === "indexing" && name === "race") status(true);
			if (name === "multi") respond({ changes: { [uri]: edits("multi"), [other]: edits("multi") } });
			else if (name === "resource") respond({ documentChanges: [{ kind: "delete", uri }] });
			else if (name === "external") respond({ changes: { [other]: edits("ext") } });
			else if (name === "empty") respond({ changes: { [uri]: [] } });
			else if (name === "both") respond({ changes: { [uri]: edits("x") }, documentChanges: [{ textDocument: { uri, version: null }, edits: edits("x") }] });
			else if (name === "stale") respond({ documentChanges: [{ textDocument: { uri, version: 999999 }, edits: edits("x") }] });
			else if (name === "hang") { /* never respond: triggers client timeout */ }
			else if (name === "slow") setTimeout(() => respond({ changes: { [uri]: edits("slow") } }), 2500);
			else respond({ changes: { [uri]: edits(name) } });
			break;
		}
		case "textDocument/codeAction":
			respond([
				{ title: "Run server command", command: "fixture.forbidden" },
				{ title: "Resolve suggested fix", kind: "quickfix", data: { uri } },
				{ title: "Disabled fix", kind: "quickfix", disabled: { reason: "not available" } },
				{ title: "Direct edit fix", kind: "quickfix", edit: { changes: { [uri]: edits("directfix") } } },
				{ title: "Resolve returns command", kind: "quickfix", data: { uri, command: true } },
				{ title: "a".repeat(299) + "λ", command: "fixture.forbidden" },
			]);
			break;
		case "codeAction/resolve":
			if (params.data?.command) respond({ ...params, command: "fixture.late" });
			else respond({ ...params, edit: { changes: { [params.data.uri]: edits("fixed") } } });
			break;
		case "textDocument/formatting":
		case "textDocument/rangeFormatting":
			if (uri.endsWith("noop.txt")) respond([]);
			else respond(edits("format"));
			break;
		case "shutdown": respond(null); break;
		default:
			send({ id, error: { code: -32601, message: `Unexpected fixture method ${method}` } });
	}
}

process.stdin.on("data", (chunk) => {
	buffer = Buffer.concat([buffer, chunk]);
	while (true) {
		const end = buffer.indexOf("\r\n\r\n");
		if (end === -1) break;
		const length = Number(/Content-Length:\s*(\d+)/i.exec(buffer.subarray(0, end).toString())[1]);
		const start = end + 4;
		if (buffer.length < start + length) break;
		const msg = JSON.parse(buffer.subarray(start, start + length).toString());
		buffer = buffer.subarray(start + length);
		handle(msg);
	}
});
