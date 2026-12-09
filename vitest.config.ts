import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		// Blocks real process spawns in every test file (see test/setup.ts).
		setupFiles: ["test/setup.ts"],
	},
});
