// End-to-end: invite → access request → email code → setup guide → a recorded note through the
// (stubbed) router, in Chromium with a fake microphone. CI runs it in the official Playwright
// container; e2e/serve.ts starts the server with NODE_ENV=test (no Resend, no OpenRouter).
import { join } from "node:path";
import { defineConfig } from "@playwright/test";

const RUN_DIR = join(import.meta.dirname, ".run");

export default defineConfig({
	testDir: ".",
	testMatch: "*.e2e.ts",
	timeout: 120_000,
	expect: { timeout: 15_000 },
	retries: 0,
	workers: 1,
	reporter: process.env.CI ? [["list"], ["github"]] : "list",
	outputDir: join(import.meta.dirname, "..", "test-results"),
	use: {
		baseURL: "http://127.0.0.1:3397",
		browserName: "chromium",
		permissions: ["microphone"],
		trace: "retain-on-failure",
		screenshot: "only-on-failure",
		launchOptions: {
			args: [
				"--use-fake-ui-for-media-stream",
				"--use-fake-device-for-media-stream",
				`--use-file-for-fake-audio-capture=${join(RUN_DIR, "speech.wav")}`,
			],
		},
	},
	webServer: {
		command: "bun scripts/build-web.ts && bun e2e/serve.ts",
		cwd: join(import.meta.dirname, ".."),
		url: "http://127.0.0.1:3397/healthz",
		timeout: 60_000,
		reuseExistingServer: false,
		stdout: "pipe",
		stderr: "pipe",
	},
});
