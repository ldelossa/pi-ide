import { execFile } from "node:child_process";
import { readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

// Use only an empty, disposable test workspace. Do not inherit the user's Git identity or hooks.
export async function reviewHistory(cwd) {
	if ((await readdir(cwd)).length) throw new Error("Expected an empty review fixture directory");
	const git = async (...args) => (await exec("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false",
		"-c", "user.name=Review Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd })).stdout.trim();
	const commit = async subject => {
		await git("add", "-A");
		await git("commit", "-qm", subject);
		return git("rev-parse", "HEAD");
	};
	const file = (name, text) => writeFile(join(cwd, name), text);
	await git("init", "-q", "-b", "main");
	const search = (guard, cancel) => `import { fetchHits } from './transport.js';

export const state = { results: [], loading: false };
${guard ? "let generation = 0;\n" : ""}${cancel ? "let active;\n" : ""}
function endpoint(query) {
  const params = new URLSearchParams({ q: query });
  return '/search?' + params;
}

export async function search(query) {
  const url = endpoint(query);
  state.loading = true;
${guard ? "  const id = ++generation;\n" : ""}${cancel ? "  active?.abort();\n  active = new AbortController();\n" : ""}  try {
    const hits = await fetchHits(url${cancel ? ", active.signal" : ""});
    ${guard ? "if (id === generation) " : ""}state.results = hits;
${cancel ? "  } catch (err) {\n    if (err.name !== 'AbortError') throw err;\n" : ""}  } finally {
    ${guard ? "if (id === generation) " : ""}state.loading = false;
  }
}
`;
	await file("search.js", search(false, false));
	await file("transport.js", "export async function fetchHits(url) {\n  const response = await fetch(url);\n  return response.json();\n}\n");
	await file("manual test.txt", "Check that a slow reply cannot replace a newer result.\n");
	const base = await commit("Add basic search");
	await git("switch", "-qc", "topic");
	await file("search.js", search(true, false));
	const first = await commit("Ignore stale search replies");
	await file("search.js", search(true, true));
	await file("transport.js", "export async function fetchHits(url, signal) {\n  const response = await fetch(url, { signal });\n  return response.json();\n}\n");
	const second = await commit("Cancel superseded requests");
	await unlink(join(cwd, "manual test.txt"));
	await file("search.test.mjs", `import test from 'node:test';
import assert from 'node:assert/strict';
import { search, state } from './search.js';

test('a late reply cannot replace a newer result', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', () => new Promise(resolve => {
    requests.push(value => resolve({ json: async () => [value] }));
  }));
  const first = search('pi');
  const last = search('pine');
  requests[1]('pine');
  await last;
  requests[0]('pie');
  await first;
  assert.deepEqual(state.results, ['pine']);
});
`);
	const head = await commit("Test out-of-order replies");
	await git("switch", "-q", "main");
	return { git, base, first, second, head };
}
