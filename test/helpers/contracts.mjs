import assert from "node:assert/strict";
import Ajv from "ajv";
import inputs from "../../protocol/inputs.schema.json" with { type: "json" };
import payloads from "../../protocol/payloads.schema.json" with { type: "json" };

// Unversioned editors can omit the trailing review revision.
const ajv = new Ajv({ strictTuples: false, allErrors: true });
ajv.addSchema(inputs, "inputs").addSchema(payloads, "payloads");
export const tools = inputs.definitions;

function validate(group, name, value) {
	const check = ajv.getSchema(`${group}#/definitions/${name}`);
	assert.ok(check, `Unknown ${group} schema: ${name}`);
	assert.ok(check(value), `${group}/${name}: ${ajv.errorsText(check.errors)}`);
	return value;
}
export const input = (name, args) => validate("inputs", name, args);
export const payload = (name, value) => validate("payloads", name, value);

const jsonTools = new Set(["codeReview", "lspRequest", "readEditorBuffer", "getDiagnostics", "getOpenEditorTabs"]);
export function decode(name, reply) {
	const items = payload("content", reply.content).map((item) => item.text);
	if (!jsonTools.has(name)) return payload(name, items);
	assert.equal(items.length, 1, name);
	return payload(name, JSON.parse(items[0]));
}

// Descriptions and nested dialect annotations are not wire constraints.
export function constraints(schema) {
	return JSON.parse(JSON.stringify(schema, (key, value) => {
		if (key === "description" || key === "$schema") return undefined;
		if (key === "required" || key === "enum") return [...value].sort();
		return value;
	}));
}
