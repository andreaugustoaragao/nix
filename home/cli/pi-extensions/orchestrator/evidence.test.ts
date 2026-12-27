import assert from "node:assert/strict";
import test from "node:test";
import { deployment, Evidence, nonInvalidatingBash, validCheck } from "./evidence.ts";

const brief = (...verification: string[]) => ({ action: "execute" as const, summary: "test", steps: ["verify"], verification });
function evidence(...checks: string[]) {
	const e = new Evidence("/repo");
	e.add(brief(...checks));
	return e;
}
const write = (e: Evidence, path: string) => e.observe("write", { path }, true, true, false, "");
const bash = (e: Evidence, command: string, ok = true, output = "", start = e.revision) =>
	e.observe("bash", { command }, ok, true, false, output, start);
const read = (e: Evidence, path: string, output = "body", offset?: number, limit?: number, start = e.revision) =>
	e.observe("read", { path, offset, limit }, true, false, false, output, start);

test("only observed work counts; read-only exploration and declarations do not", () => {
	const e = evidence("read: a", "bash: ./verify");
	assert.equal(e.hasWork, false);
	read(e, "a");
	bash(e, "git status --short && git diff | head");
	assert.equal(e.hasWork, false);
	assert.equal(e.staleOnly, false);
	bash(e, "./verify", false);
	assert.equal(e.hasWork, true);
	e.add(brief("read: b"), { replan: true });
	assert.equal(e.hasWork, true);
	const validation = evidence();
	bash(validation, "go test ./...");
	assert.equal(validation.hasWork, true);
	const deploy = evidence();
	bash(deploy, "systemctl restart demo", false);
	assert.equal(deploy.hasWork, true);
	assert.equal(deploy.reviewable, false);
});

test("reads depend on a normalized file; validation and runtime depend on the whole revision", () => {
	const e = evidence("read: a", "read: sub/b", "bash: go test ./sub", "runtime: ./probe => READY");
	read(e, "@./a");
	read(e, "/repo/sub/b");
	bash(e, "go test ./sub");
	bash(e, "./probe", true, "READY");
	assert.equal(e.status, "passed");
	e.reviewed = true;
	write(e, "./sub/../a");
	assert.equal(e.reviewed, false);
	assert.equal(e.revision, 1);
	assert.deepEqual(e.audit(false).checks, ["missing", "passed", "missing", "missing"]);
	assert.equal(e.staleOnly, true);
	assert.deepEqual(e.recheck, ["read a", "go test ./sub", "./probe"]);
	assert.deepEqual(e.snapshot().checks.map(c => Boolean(c.stale)), [true, false, true, true]);
	read(e, "a");
	bash(e, "go test ./sub");
	bash(e, "./probe", true, "READY");
	assert.equal(e.status, "passed");
	assert.equal(e.staleOnly, false);
	assert.deepEqual(e.recheck, []);
	assert.equal(e.audit(true).invalidator, undefined);
});

test("late results cannot certify intervening writes, except an unrelated file read", () => {
	const e = evidence("read: a", "read: b", "bash: go test ./...");
	const start = e.revision;
	write(e, "a");
	read(e, "a", "old", 1, undefined, start);
	read(e, "b", "current", 1, undefined, start);
	bash(e, "go test ./...", true, "", start);
	assert.deepEqual(e.audit(false).checks, ["missing", "passed", "missing"]);
	assert.equal(e.staleOnly, false);
	read(e, "a");
	bash(e, "go test ./...");
	bash(e, "go test ./...", false, "", start);
	assert.equal(e.status, "passed");
	bash(e, "./unknown", false);
	read(e, "b", "old", 1, undefined, start);
	assert.equal(e.revision, 2);
	assert.equal(e.audit(false).staleCount, 3);
	assert.equal(e.audit(false).invalidator, "unknown");
});

test("multi-file edits only narrow invalidation on complete applied file metadata", () => {
	const e = evidence("read: a", "read: b", "read: c");
	for (const path of ["a", "b", "c"]) read(e, path);
	const details = { applied: true, filesTouched: 2, fileChanges: [{ path: "a" }, { path: "b" }] };
	e.observe("ast_edit", { paths: ["."], apply: true }, true, true, false, "", 0, false, details);
	assert.deepEqual(e.audit(false).checks, ["missing", "missing", "passed"]);
	e.observe("ast_edit", { paths: ["."], apply: true }, true, true, false, "", 1, false, { ...details, truncated: true });
	assert.equal(e.audit(false).staleCount, 3);
	assert.equal(e.audit(false).invalidator, "other");
	read(e, "a");
	e.observe("lsp", { action: "rename", path: "c" }, true, true, false, "");
	assert.equal(e.audit(false).staleCount, 3);
});

test("audit retains last attempts through invalidation but no labels, paths, output or argv", () => {
	const e = evidence("read: private-name", "bash: ./private-cmd", "runtime: ./private-probe => PRIVATE_MARKER");
	read(e, "private-name", "private contents");
	bash(e, "./private-cmd", false, "private output");
	e.blocked("bash", { command: "./private-probe" });
	write(e, "private-name");
	const audit = e.audit(true);
	assert.equal(audit.status, "failed");
	assert.equal(audit.staleCount, 1);
	assert.equal(audit.invalidator, "edit");
	assert.deepEqual(audit.checks, ["missing", "failed", "blocked"]);
	assert.deepEqual(audit.attempts.map(a => [a.status, a.revision, a.stale, a.invalidator]), [
		["passed", 0, true, "edit"], ["failed", 0, false, undefined], ["blocked", 0, false, undefined],
	]);
	assert.doesNotMatch(JSON.stringify(audit), /private|\/repo|\.\//i);
	assert.equal(e.staleOnly, false);
	bash(e, "./private-cmd");
	assert.equal(e.staleOnly, false);
	bash(e, "./private-probe", true, "PRIVATE_MARKER");
	assert.equal(e.staleOnly, true);
	e.add(brief("read: unseen"));
	assert.equal(e.staleOnly, false);
	assert.equal(audit.attempts[1]!.status, "failed");
});

test("the implicit extension gate is stale only after a real pass; unresolved deployment excludes auto-recheck", () => {
	const e = evidence();
	write(e, "home/cli/pi-extensions/test.ts");
	assert.equal(e.staleOnly, false);
	bash(e, "tsc --noEmit");
	write(e, "package.json");
	assert.equal(e.staleOnly, true);
	assert.deepEqual(e.recheck, ["pi-extensions TypeScript build"]);
	assert.equal(e.audit(false).extensionAttempt?.status, "passed");
	assert.equal(e.audit(false).staleCount, 1);
	assert.ok(e.guard("bash", { command: "systemctl restart demo" }));
	assert.equal(e.staleOnly, false);
	bash(e, "tsc --noEmit");
	bash(e, "systemctl restart demo");
	write(e, "package.json");
	assert.equal(e.staleOnly, false);
	bash(e, "tsc --noEmit");
	assert.equal(e.status, "missing", "a build cannot certify deployment of changed source");
});

test("a post-deployment probe routes stale observations to recheck, not the successful side effect", () => {
	const e = evidence("bash: ./verify", "read: a");
	bash(e, "./verify");
	read(e, "a");
	bash(e, "systemctl restart demo");
	bash(e, "./inspect-status --format short");
	assert.equal(e.staleOnly, true);
	assert.deepEqual(e.recheck, ["./verify", "read a"]);
	assert.equal(e.audit(false).deployment, "passed");
	assert.equal(e.status, "missing");
	bash(e, "./verify");
	read(e, "a");
	assert.equal(e.status, "passed");
	bash(e, "systemctl restart demo", false);
	bash(e, "./inspect-status");
	assert.equal(e.staleOnly, false);
	assert.equal(e.status, "failed");
});

test("argv-equivalent replans preserve outcomes and deduplicate without conflating stronger requirements", () => {
	const e = evidence("bash: go test ./...", "bash: pi-rs go   test './...' 2>&1", "read: file", "read: ./file",
		"bash: nix build .#check", "bash: nix build -L '/repo#check'", "bash: ./check 'a b'", "bash: ./check a b");
	assert.equal(e.checks.length, 5);
	bash(e, "go test -v ./...");
	bash(e, "nix build .#check");
	bash(e, "./check \"a b\"", false);
	e.add(brief("bash: go test -v ./...", "bash: go test -race ./...", "bash: go test -count=1 ./...",
		"bash: nix build /repo#check", "bash: nix build --no-link .#check", "bash: ./check a\\ b"), { replan: true });
	assert.deepEqual(e.audit(false).checks, ["passed", "missing", "missing", "passed", "missing", "failed"]);
	bash(e, "go test -race -count=1 ./...");
	bash(e, "nix build --no-link .#check");
	bash(e, "./check 'a b'");
	assert.equal(e.status, "passed");
});

test("runtime is sticky, requires exact standalone argv and one exact untruncated output line", () => {
	const e = evidence("runtime: go test ./... => READY");
	assert.equal(e.requiresReview, true);
	for (const cmd of ["go test -race ./...", "cd /repo && go test ./...", "go test ./... && echo READY", "go test ./... | cat"]) {
		assert.equal(e.matchesDeclaredBash(cmd), false);
		bash(e, cmd, true, "READY");
		assert.notEqual(e.status, "passed");
	}
	for (const text of [" READY", "READY ", "not READY", "READY later"]) {
		bash(e, "go test ./...", true, text);
		assert.equal(e.status, "failed");
	}
	e.observe("bash", { command: "go test ./..." }, true, true, false, "READY", e.revision, true);
	assert.equal(e.status, "failed");
	e.observe("bash", { command: "go test ./..." }, true, true, false, "READY", e.revision, false, { fullOutputPath: "truncated" });
	assert.equal(e.status, "failed");
	bash(e, "pi-rs go test './...'", true, "starting\r\nREADY\r\n");
	assert.equal(e.status, "passed");
	e.add(brief("runtime: go test './...' => READY", "runtime: go test ./... => DIFFERENT"), { replan: true });
	assert.deepEqual(e.audit(false).checks, ["passed", "missing"]);
	e.add(brief("read: a"), { replan: true });
	read(e, "a");
	assert.equal(e.requiresReview, true);
	assert.equal(e.snapshot().runtimeMissing, true);
	assert.equal(e.staleOnly, false);
});

test("full reads accept offset one and short EOF, never an unproven page or invalid range", () => {
	for (const [offset, limit] of [[undefined, undefined], [1, undefined], [1, 20]]) {
		const e = evidence("read: a");
		read(e, "a", "a\nb", offset, limit);
		assert.equal(e.status, "passed");
	}
	for (const [offset, limit] of [[1, 2], [2, 20], [1, 0], [1, -1], [0, 2], [1.5, 20]]) {
		const e = evidence("read: a");
		read(e, "a", "a\nb", offset, limit);
		assert.equal(e.status, "missing");
	}
});

const first = "line 1\nline 2\n\n[3 more lines in file. Use offset=3 to continue.]";
const tail = "line 3\nline 4\nline 5";
test("Pi's limit-only footer has no details: require contiguous pages and a consistent EOF", () => {
	const e = evidence("read: a");
	read(e, "a", first, 1, 2);
	read(e, "a", "line 5", 5);
	assert.equal(e.status, "missing");
	write(e, "unrelated");
	read(e, "a", "line 3\nline 4\n\n[1 more lines in file. Use offset=5 to continue.]", 3, 2);
	assert.equal(e.status, "passed");
	write(e, "a");
	read(e, "a", first, 1, 2);
	read(e, "a", "too short", 3);
	assert.equal(e.status, "missing");
	read(e, "a", first, 1, 2);
	read(e, "a", tail, 3, 3);
	assert.equal(e.status, "passed");
});

test("out-of-order full-sized pages require independent evidence of total file length", () => {
	const e = evidence("read: a");
	read(e, "a", tail, 3, 3);
	read(e, "a", "line 1\nline 2", 1, 2);
	assert.equal(e.status, "missing");
	read(e, "a", first, 1, 2);
	assert.equal(e.status, "passed");
	write(e, "a");
	e.observe("read", { path: "a" }, true, false, false, "line 1\nline 2", e.revision, true,
		{ truncation: { truncated: true, outputLines: 2 } });
	assert.equal(e.status, "missing");
	read(e, "a", tail, 3);
	assert.equal(e.status, "passed");
});

test("pages do not cross versions or files, nor bridge an opaque mutation", () => {
	for (const invalidate of [(e: Evidence) => write(e, "a"), (e: Evidence) => bash(e, "./opaque")]) {
		const e = evidence("read: a", "read: b");
		read(e, "a", first, 1, 2);
		invalidate(e);
		read(e, "a", tail, 3);
		read(e, "a", first, 1, 2, 0);
		read(e, "b", first, 1, 2);
		assert.deepEqual(e.audit(false).checks, ["missing", "missing"]);
		read(e, "a", first, 1, 2);
		assert.deepEqual(e.audit(false).checks, ["passed", "missing"]);
	}
});

test("Pi byte and line caps only advance by complete displayed lines, never by requested limit", () => {
	const footer = "line 1\nline 2\n\n[Showing lines 1-2 of 5 (50.0KB limit). Use offset=3 to continue.]";
	const cut = { truncated: true, outputLines: 2, totalLines: 4, lastLinePartial: false, firstLineExceedsLimit: false };
	for (const [text, truncation, status] of [
		[footer, cut, "passed"], [footer.replace(" (50.0KB limit)", ""), cut, "passed"],
		[footer, { ...cut, lastLinePartial: true }, "missing"], [footer, { ...cut, outputLines: 3 }, "missing"],
		[footer.replace("offset=3", "offset=4"), cut, "missing"], ["[Line 1 is 60KB, exceeds 50KB limit.]", { ...cut, firstLineExceedsLimit: true }, "missing"],
	] as const) {
		const e = evidence("read: a");
		e.observe("read", { path: "a", limit: 4 }, true, false, false, text, e.revision, true, { truncation });
		assert.equal(e.status, "missing");
		read(e, "a", tail, 3);
		assert.equal(e.status, status);
	}
});

test("safe compound observers preserve freshness, but cannot manufacture test/patch evidence", () => {
	const e = evidence("read: a", "bash: go test ./...");
	read(e, "a");
	bash(e, "go test ./...");
	for (const cmd of ["git diff | sed -n '1,150p'; git status --short", "git diff --check && git status --porcelain",
		"git diff --stat; printf '%s' 'status'; git status -sb", "gofmt -d app.go && git status -sb", "nixfmt --check x.nix; git diff"]) {
		assert.equal(nonInvalidatingBash(cmd), true, cmd);
		bash(e, cmd);
		assert.equal(e.status, "passed", cmd);
	}
	e.observe("bash", { command: "echo 'git diff'" }, true, false, true, "@@ -1 +1 @@\n-x\n+y");
	assert.equal(e.reviewed, false);
	assert.equal(e.matchesDeclaredBash("go test ./... | sed -n '1,20p'"), false);
	for (const cmd of ["git diff | sed -n '1,20p;w file'", "git diff | sed -n '1e touch file'", "git diff | tee file",
		"git diff > file; git status", "git status && ./unknown", "git diff | gofmt -w a", "git diff | sed -i 's/a/b/' x", "git diff | sed -n '1p' $(touch x)",
		"git diff --ext-diff", "git diff && git commit -m hello", "git diff && git push", "git diff | go test -exec ./runner"]) {
		assert.equal(nonInvalidatingBash(cmd), false, cmd);
		bash(e, cmd);
		assert.equal(e.status, "missing", cmd);
		read(e, "a");
		bash(e, "go test ./...");
	}
});

test("deployment classifies executable positions, not data arguments to observers", () => {
	for (const command of ["echo nixos-rebuild switch", "echo 'cp a /usr/bin/demo'", "rg 'systemctl restart x' docs",
		"git grep 'nixos-rebuild switch'", "printf '%s' 'docker compose up'", "bash -lc 'echo systemctl restart foo'",
		"git status; echo 'helm upgrade demo'; grep 'kubectl apply' README", "sudo echo 'home-manager switch'"]) {
		assert.equal(deployment("bash", { command }), undefined, command);
	}
	assert.equal(deployment("elevate", { argv: ["echo", "systemctl restart foo"] }), undefined);
	for (const command of ["'nixos-rebuild' 'switch'", "echo ok && /bin/systemctl --user restart foo", "sudo -u root env X=y home-manager switch",
		"bash -lc 'systemctl restart demo'", "sh -c 'nixos-rebuild switch'", "wrapper -- /bin/systemctl restart demo",
		"nixos-rebuild switch >log", "echo $(systemctl restart foo)", "docker compose -f file up -d", "kubectl -n ns apply -f spec"]) {
		assert.equal(deployment("bash", { command }), "activation", command);
		assert.equal(validCheck(`bash: ${command}`), false, command);
	}
	assert.equal(deployment("elevate", { argv: ["/bin/bash", "-lc", "/nix/store/abc/bin/switch-to-configuration switch"] }), "activation");
	assert.equal(deployment("bash", { command: "sudo install -m755 demo /usr/local/bin/demo" }), "binary");
	assert.equal(deployment("bash", { command: "echo hi; mv demo ~/.local/share/tern/build/tern" }), "binary");
	assert.equal(deployment("write", { path: "/usr/local/bin/demo" }), "binary");
	assert.equal(validCheck("bash: 'echo' passed"), false);
	assert.equal(validCheck("bash: pi-rs git 'status'"), false);
});

test("an applied workspace edit invalidates deployment even with incomplete file metadata", () => {
	for (const name of ["lsp", "ast_edit"]) {
		const e = evidence("bash: ./verify");
		bash(e, "./verify");
		bash(e, "systemctl restart demo");
		e.observe(name, { apply: true }, true, true, false, "");
		assert.equal(e.staleOnly, false);
		bash(e, "./verify");
		assert.equal(e.audit(true).deployment, "missing");
		assert.equal(e.status, "missing");
	}
});

test("only a real successful deployment resolves failure; blocked binary requires runtime across replan", () => {
	const e = evidence("bash: go test ./...");
	const activate = { argv: ["nixos-rebuild", "switch"] };
	bash(e, "go test ./...");
	e.observe("elevate", activate, false, true, false, "");
	e.observe("elevate", { argv: ["true"] }, true, true, false, "");
	assert.equal(e.status, "failed");
	assert.equal(e.audit(false).staleCount, 1);
	bash(e, "go test ./...");
	assert.equal(e.guard("elevate", activate), undefined);
	for (const command of ["systemctl restart demo", "wrapper nixos-rebuild switch", "nixos-rebuild switch || true", "nixos-rebuild switch --help"]) {
		bash(e, command);
		assert.equal(e.status, "failed", command);
	}
	e.observe("elevate", activate, true, true, false, "");
	assert.equal(e.status, "passed");
	const binary = evidence();
	binary.blocked("bash", { command: "cp demo /usr/bin/demo" });
	assert.equal(binary.requiresReview, true);
	binary.add(brief("read: a"), { replan: true });
	read(binary, "a");
	assert.equal(binary.status, "missing");
	assert.equal(binary.hasWork, true);
});
