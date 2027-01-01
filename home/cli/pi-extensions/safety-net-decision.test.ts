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
		"git log -n 5 2>&1 | head -n 10",
		"git status 2>/dev/null",
		"git branch --list",
		"find src -name '*.ts'",
		"sed -n '1,10p' file.txt",
		"sed 's/foo/bar/g' file.txt",
		"nixfmt --check a.nix",
		"prettier --check a.ts",
		"shfmt -d a.sh",
		"ruff check src/",
		"ruff format --check src/",
		"eslint src/",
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
		"echo hi >/dev/null",
		"cat < in.txt",
		"echo hi & id",
		"(git status)",
		"echo $(whoami)",
		"echo `id`",
		`echo "unbalanced`,
		"sudo ls",
		"command rm -rf tmp",
		"fd . -x rm",
		"fd -Hx rm",
		"fd . --exec rm",
		"rg --pre sh foo",
		"rg --pre=sh foo",
		"sort -o out.txt file.txt",
		"sort -uo out.txt file.txt",
		"sort --output=out.txt file.txt",
		"yq -i '.a = 1' f.yaml",
		"yq --inplace '.a = 1' f.yaml",
		"sed -i 's/a/b/' file.txt",
		"sed -ni 's/a/b/' file.txt",
		"sed -f script.sed file.txt",
		"sed '1w out.txt' file.txt",
		"sed 's/a/b/w out.txt' file.txt",
		"sed 's/a/b/e' file.txt",
		"git diff --output=/tmp/x",
		"git diff --ext-diff",
		"git diff --textconv",
		"git branch newbranch",
		"git branch -l foo",
		"git branch -u origin/main",
		"git branch -f main",
		"go test -exec=sh ./...",
		"go test -toolexec sh ./...",
		"go build -o /tmp/bin .",
		"nix eval --impure --expr 1",
		"nix build --option sandbox false .#x",
		"nix build -o /tmp/out .#x",
		"nix build --out-link /tmp/out .#x",
		"nix fmt",
		"node -e 'process.exit(1)'",
		"node -r ./evil.cjs --test",
		"node --require ./evil.cjs --test",
		"node --import ./evil.mjs --test",
		"node --loader ./evil.mjs --test",
		"nixfmt a.nix",
		"prettier a.ts",
		"shfmt -w a.sh",
		"shfmt a.sh",
		"ruff format src/",
		"ruff check --fix src/",
		"eslint --fix src/",
		"cat /run/secrets/foo",
		"cat secrets/tala.yaml",
		"cat .env.local",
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
