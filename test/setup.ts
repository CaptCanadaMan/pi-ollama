import { vi } from "vitest";

// No test may start a real process. The only thing in pi-ollama that spawns is
// the real Ollama launcher (autostart.ts), and a test that reached it would
// start Ollama on the developer's machine. Tests pass their own launcher in;
// if one ever falls through to the real one, it fails here instead.
vi.mock("node:child_process", () => ({
	spawn: (command: string) => {
		throw new Error(`a test tried to start a real process (${command}) - pass a fake launcher in`);
	},
}));
