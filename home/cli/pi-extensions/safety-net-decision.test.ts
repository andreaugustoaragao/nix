import assert from "node:assert/strict";
import test from "node:test";
import "./lib/test-setup.ts";

const safetyNet = await import("./safety-net.ts");

function createHarness(opts: {
	env?: Record<string, string | undefined>;
	hasUI?: boolean;
	mode?: string;
	selectChoice?: string;
	fetchImpl?: typeof fetch;
}) {
	let toolCallHandler: ((event: any, ctx: any) => Promise<any>) | undefined;
	const selectCalls: Array<{ title: string; options: string[] }> = [];

	const pi = {
		on(name: string, fn: (event: any, ctx: any) => Promise<any>) {
			if (name === "tool_call") toolCallHandler = fn;
		},
		registerCommand() {},
	};

	safetyNet.default(pi as never, {
		env: opts.env ?? { LOCAL_DECISION_URL: "http://decision.test/v1/systemone" },
		fetchImpl: opts.fetchImpl,
		grantsFilePath: "/tmp/nonexistent-safety-net-grants-test.json",
	});

	const ctx = {
		cwd: "/repo",
		hasUI: opts.hasUI ?? true,
		mode: opts.mode ?? "tui",
		ui: {
			notify() {},
			async select(title: string, options: string[]) {
				selectCalls.push({ title, options });
				return opts.selectChoice;
			},
		},
	};

	return {
		selectCalls,
		call: (toolName: string, input: Record<string, unknown>) =>
			toolCallHandler!({ toolName, input }, ctx),
	};
}

function decisionResponse(choice: string, probability: number) {
	return new Response(
		JSON.stringify({
			answers: {
				bash_risk: {
					type: "choice",
					choice,
					probabilities: { [choice]: probability },
				},
			},
		}),
		{ status: 200 },
	);
}

test("isSafeDevBashCommand allows routine readonly/dev commands and rejects mutating/dynamic commands", () => {
	const safe = [
		"git status",
		"git diff --stat",
		"ls -la",
		"rg foo src",
		"go test ./...",
		"nix build --no-link .#checks.x86_64-linux.fast",
		"node --experimental-strip-types --test foo.test.ts",
		"git log -n 5 | head -n 10",
		"find src -name '*.ts'",
	];
	for (const cmd of safe) {
		assert.equal(safetyNet.isSafeDevBashCommand(cmd), true, `expected safe: ${cmd}`);
	}

	const unsafe = [
		"git commit -m wip",
		"git push origin main",
		"rm -rf ./tmp",
		"curl https://example.com",
		"echo hi > out.txt",
		"echo $(whoami)",
		"echo `id`",
		"sudo ls",
		"node -e 'process.exit(1)'",
		"sed -i 's/a/b/' file.txt",
	];
	for (const cmd of unsafe) {
		assert.equal(safetyNet.isSafeDevBashCommand(cmd), false, `expected unsafe: ${cmd}`);
	}
});

test("Tier-1 findings take precedence without calling semantic classifier", async () => {
	let fetchCalls = 0;
	const h = createHarness({
		selectChoice: "Block",
		fetchImpl: async () => {
			fetchCalls++;
			return decisionResponse("safe_dev", 0.99);
		},
	});
	const res = await h.call("bash", { command: "rm -rf /" });
	assert.equal(res?.block, true);
	assert.equal(fetchCalls, 0);
	assert.equal(h.selectCalls.length, 1);
});

test("safe fast-path bash commands skip semantic classifier", async () => {
	let fetchCalls = 0;
	const h = createHarness({
		fetchImpl: async () => {
			fetchCalls++;
			return decisionResponse("destructive_local", 0.99);
		},
	});
	for (const command of ["git status", "ls -la", "go test ./...", "rg pattern src"]) {
		const res = await h.call("bash", { command });
		assert.equal(res, undefined);
	}
	assert.equal(fetchCalls, 0);
	assert.equal(h.selectCalls.length, 0);
});

test("semantic escalation prompts non-grantable Allow once / Block in TUI and handles low confidence", async () => {
	// Block path
	const hBlock = createHarness({
		selectChoice: "Block",
		fetchImpl: async () => decisionResponse("unasked_git_write", 0.92),
	});
	const blocked = await hBlock.call("bash", { command: 'git commit -m "wip"' });
	assert.equal(blocked?.block, true);
	assert.equal(hBlock.selectCalls.length, 1);
	assert.deepEqual(hBlock.selectCalls[0]?.options, ["Allow once", "Block"]);

	// Allow once path
	const hAllow = createHarness({
		selectChoice: "Allow once",
		fetchImpl: async () => decisionResponse("unasked_git_write", 0.92),
	});
	const allowed = await hAllow.call("bash", { command: 'git commit -m "wip"' });
	assert.equal(allowed, undefined);
	assert.equal(hAllow.selectCalls.length, 1);

	// safe_dev or low confidence skips prompt
	const hSafe = createHarness({
		fetchImpl: async () => decisionResponse("safe_dev", 0.95),
	});
	assert.equal(await hSafe.call("bash", { command: "python3 --version" }), undefined);
	assert.equal(hSafe.selectCalls.length, 0);

	const hLow = createHarness({
		fetchImpl: async () => decisionResponse("destructive_local", 0.72),
	});
	assert.equal(await hLow.call("bash", { command: "rm ./tmp/foo" }), undefined);
	assert.equal(hLow.selectCalls.length, 0);
});

test("non-interactive mode never calls semantic classifier and never blocks on semantic guesses", async () => {
	let fetchCalls = 0;
	for (const modeOpts of [{ hasUI: false, mode: "tui" }, { hasUI: true, mode: "print" }]) {
		const h = createHarness({
			...modeOpts,
			fetchImpl: async () => {
				fetchCalls++;
				return decisionResponse("destructive_local", 0.99);
			},
		});
		const res = await h.call("bash", { command: 'git commit -m "wip"' });
		assert.equal(res, undefined);
		assert.equal(h.selectCalls.length, 0);
	}
	assert.equal(fetchCalls, 0);
});

test("semantic classifier fails open on network errors and non-2xx responses", async () => {
	const hErr = createHarness({
		fetchImpl: async () => {
			throw new Error("ECONNREFUSED");
		},
	});
	assert.equal(await hErr.call("bash", { command: 'git commit -m "wip"' }), undefined);
	assert.equal(hErr.selectCalls.length, 0);

	const h500 = createHarness({
		fetchImpl: async () => new Response("error", { status: 503 }),
	});
	assert.equal(await h500.call("bash", { command: 'git commit -m "wip"' }), undefined);
	assert.equal(h500.selectCalls.length, 0);
});
