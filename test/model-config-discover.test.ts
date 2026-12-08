import { describe, expect, it } from "vitest";
import { formatIssue, loadModelConfig } from "../src/model-config.js";

// `discover` in pi-ollama.json (forge #15): the models to look up at load,
// instead of everything the server has. Hand-edited, so a value that can't be
// used is dropped and reported, and discovery stays as it is without it.

describe("discover", () => {
	it("reads the named models, in the order they were written", () => {
		const { config, issues } = loadModelConfig({ discover: ["gemma4:12b", "qwen3:8b"] });

		expect(issues).toEqual([]);
		expect(config.discover).toEqual(["gemma4:12b", "qwen3:8b"]);
	});

	it("is absent when the file doesn't set it", () => {
		const { config, issues } = loadModelConfig({ models: {} });

		expect(issues).toEqual([]);
		expect(config.discover).toBeUndefined();
	});

	it("trims names and keeps one of each", () => {
		const { config, issues } = loadModelConfig({ discover: [" gemma4:12b ", "gemma4:12b"] });

		expect(issues).toEqual([]);
		expect(config.discover).toEqual(["gemma4:12b"]);
	});

	it.each([
		["a string", "gemma4:12b"],
		["an object", { "gemma4:12b": true }],
		["a number in the list", ["gemma4:12b", 7]],
		["an empty name in the list", ["gemma4:12b", "  "]],
		["null", null],
	])("drops %s and says so", (_what, value) => {
		const { config, issues } = loadModelConfig({ discover: value });

		expect(config.discover).toBeUndefined();
		expect(issues).toHaveLength(1);
		expect(issues[0]).toMatchObject({ severity: "error", path: "discover" });
		expect(issues[0]?.message).toMatch(/must be a list of model names .* - ignored, every model is discovered$/);
	});

	it("treats an empty list as a mistake, not as 'register nothing'", () => {
		const { config, issues } = loadModelConfig({ discover: [] });

		expect(config.discover).toBeUndefined();
		expect(issues.map(formatIssue)).toEqual([
			'pi-ollama config: discover = [] names no models - ignored, every model is discovered',
		]);
	});
});
