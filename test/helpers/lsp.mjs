import { registerLspTools } from "../../lsp-tools.ts";

export function waitTool(client) {
	let tool;
	registerLspTools({ registerTool(def) { if (def.name === "lsp_wait_ready") tool = def; } }, null, () => client);
	return async (args, signal, update) => {
		const reply = await tool.execute("wait", args, signal, update, { cwd: process.cwd() });
		return JSON.parse(reply.content[0].text);
	};
}
