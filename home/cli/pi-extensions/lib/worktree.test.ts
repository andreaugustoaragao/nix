import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
	OWNER_METADATA_FILE,
	createSubagentWorktree,
	detectWorktreeTopologySync,
	ensureWorktreesExcluded,
	isAllowedWorktreeDestination,
	pruneOrphanSubagentWorktrees,
	resolveRealishPath,
	sanitizeWorktreeSlug,
	summarizeAndCleanupWorktree,
} from "./worktree.ts";

function git(args: string[], cwd: string): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_SYSTEM: "/dev/null",
			GIT_AUTHOR_NAME: "Test User",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test User",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	}).trim();
}

function makeTempRepo(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wt-test-"));
	git(["init", "-b", "main"], dir);
	fs.writeFileSync(path.join(dir, "README.md"), "hello\n", "utf8");
	fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
	fs.writeFileSync(path.join(dir, "sub", "file.txt"), "nested\n", "utf8");
	git(["add", "."], dir);
	git(["commit", "-m", "initial"], dir);
	return fs.realpathSync(dir);
}

test("detectWorktreeTopologySync distinguishes main checkout, linked worktree, detached HEAD, submodule, and bare repo", () => {
	const repo = makeTempRepo();
	const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wt-bare-"));
	const bareWt = path.join(os.tmpdir(), `pi-wt-bare-linked-${process.pid}-${Date.now()}`);
	const subSource = makeTempRepo();
	try {
		const mainTopo = detectWorktreeTopologySync(path.join(repo, "sub"));
		assert.ok(mainTopo);
		assert.equal(mainTopo!.isLinkedWorktree, false);
		assert.equal(mainTopo!.worktreeRoot, repo);
		assert.equal(mainTopo!.mainRepoRoot, repo);
		assert.equal(mainTopo!.branch, "main");

		// Linked worktree
		const linkedPath = path.join(repo, ".worktrees", "feat-a");
		fs.mkdirSync(path.dirname(linkedPath), { recursive: true });
		git(["worktree", "add", "-b", "feat-a", linkedPath, "HEAD"], repo);
		const linkedTopo = detectWorktreeTopologySync(path.join(linkedPath, "sub"));
		assert.ok(linkedTopo);
		assert.equal(linkedTopo!.isLinkedWorktree, true);
		assert.equal(linkedTopo!.worktreeRoot, fs.realpathSync(linkedPath));
		assert.equal(linkedTopo!.mainRepoRoot, repo);
		assert.equal(linkedTopo!.branch, "feat-a");
		assert.equal(linkedTopo!.slug, "feat-a");

		// Detached HEAD in linked worktree
		git(["checkout", "--detach", "HEAD"], linkedPath);
		const detachedTopo = detectWorktreeTopologySync(linkedPath);
		assert.ok(detachedTopo);
		assert.equal(detachedTopo!.isLinkedWorktree, true);
		assert.equal(detachedTopo!.branch, null);

		// Submodule (.git file without commondir/gitdir worktree structure) must NOT be misclassified
		git(["-c", "protocol.file.allow=always", "submodule", "add", subSource, "vendor/sub"], repo);
		const subTopo = detectWorktreeTopologySync(path.join(repo, "vendor", "sub"));
		assert.ok(subTopo);
		assert.equal(subTopo!.isLinkedWorktree, false);
		assert.equal(subTopo!.worktreeRoot, fs.realpathSync(path.join(repo, "vendor", "sub")));

		// Bare repo linked worktree must yield mainRepoRoot = null
		git(["clone", "--bare", repo, bareDir], os.tmpdir());
		git(["worktree", "add", "-b", "bare-feat", bareWt, "HEAD"], bareDir);
		const bareTopo = detectWorktreeTopologySync(bareWt);
		assert.ok(bareTopo);
		assert.equal(bareTopo!.isLinkedWorktree, true);
		assert.equal(bareTopo!.mainRepoRoot, null);
		assert.equal(bareTopo!.branch, "bare-feat");
	} finally {
		fs.rmSync(repo, { recursive: true, force: true });
		fs.rmSync(bareDir, { recursive: true, force: true });
		fs.rmSync(bareWt, { recursive: true, force: true });
		fs.rmSync(subSource, { recursive: true, force: true });
	}
});

test("resolveRealishPath strips leading @ and dereferences leaf symlinks", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wt-path-"));
	try {
		const realDir = fs.realpathSync(dir);
		const target = path.join(realDir, "outside.txt");
		fs.writeFileSync(target, "secret", "utf8");
		const sub = path.join(realDir, "wt");
		fs.mkdirSync(sub);
		const link = path.join(sub, "escape.txt");
		fs.symlinkSync(target, link);

		assert.equal(resolveRealishPath("@escape.txt", sub), target);
		assert.equal(resolveRealishPath("new-subdir/nonexistent.ts", sub), path.join(sub, "new-subdir", "nonexistent.ts"));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("isAllowedWorktreeDestination enforces .worktrees/ or /tmp strictly", () => {
	const fakeRepo = "/var/nonexistent-workspace/myrepo";
	assert.equal(isAllowedWorktreeDestination(path.join(fakeRepo, ".worktrees", "a"), fakeRepo), true);
	assert.equal(isAllowedWorktreeDestination(path.join(fakeRepo, ".worktrees"), fakeRepo), false);
	assert.equal(isAllowedWorktreeDestination(path.join(path.dirname(fakeRepo), "sibling-wt"), fakeRepo), false);
	assert.equal(isAllowedWorktreeDestination(path.join(fs.realpathSync(os.tmpdir()), "scratch-wt"), fakeRepo), true);
});

test("sanitizeWorktreeSlug normalizes unsafe strings and strips leading dashes", () => {
	assert.equal(sanitizeWorktreeSlug("--upload-pack=evil"), "upload-pack-evil");
	assert.equal(sanitizeWorktreeSlug("Fix Auth / Bug #42!"), "fix-auth-bug-42");
	assert.equal(sanitizeWorktreeSlug("---"), "task");
});

test("ensureWorktreesExcluded creates info dir if missing and is idempotent", () => {
	const fakeCommon = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wt-exclude-"));
	try {
		ensureWorktreesExcluded(fakeCommon);
		ensureWorktreesExcluded(fakeCommon);
		const content = fs.readFileSync(path.join(fakeCommon, "info", "exclude"), "utf8");
		assert.equal(content.match(/\.worktrees\//g)?.length, 1);
	} finally {
		fs.rmSync(fakeCommon, { recursive: true, force: true });
	}
});

test("subagent worktree lifecycle handles clean auto-remove, dirty keep, committed keep, and parallel creation", async () => {
	const repo = makeTempRepo();
	try {
		// 1. Clean worktree -> auto-removed + branch deleted + subdir preserved
		const cleanWt = await createSubagentWorktree({
			baseCwd: path.join(repo, "sub"),
			runId: 1,
			label: "clean-check",
		});
		assert.ok(fs.existsSync(cleanWt.worktreePath));
		assert.equal(path.basename(cleanWt.effectiveCwd), "sub");
		const cleanRes = await summarizeAndCleanupWorktree(cleanWt);
		assert.equal(cleanRes.kept, false);
		assert.equal(fs.existsSync(cleanWt.worktreePath), false);
		const branchesAfterClean = git(["branch", "--list", cleanWt.branch], repo);
		assert.equal(branchesAfterClean, "");

		// 2. Dirty worktree -> kept
		const dirtyWt = await createSubagentWorktree({
			baseCwd: repo,
			runId: 2,
			label: "dirty-worker",
		});
		fs.writeFileSync(path.join(dirtyWt.worktreePath, "untracked.txt"), "wip\n", "utf8");
		const dirtyRes = await summarizeAndCleanupWorktree(dirtyWt);
		assert.equal(dirtyRes.kept, true);
		assert.equal(dirtyRes.dirtyCount, 1);
		assert.equal(dirtyRes.commitCount, 0);
		assert.ok(fs.existsSync(dirtyWt.worktreePath));

		// 3. Committed worktree -> kept with commitCount & diffStat
		const commitWt = await createSubagentWorktree({
			baseCwd: repo,
			runId: 3,
			label: "commit-worker",
		});
		fs.writeFileSync(path.join(commitWt.worktreePath, "README.md"), "updated\n", "utf8");
		git(["add", "README.md"], commitWt.worktreePath);
		git(["commit", "-m", "update readme"], commitWt.worktreePath);
		const commitRes = await summarizeAndCleanupWorktree(commitWt);
		assert.equal(commitRes.kept, true);
		assert.equal(commitRes.commitCount, 1);
		assert.equal(commitRes.dirtyCount, 0);
		assert.match(commitRes.diffStat ?? "", /README\.md/);
		assert.match(commitRes.commitSummary ?? "", /update readme/);

		// 4. Parallel creation of 4 worktrees -> no lock races or slug collisions
		const parallel = await Promise.all(
			[10, 11, 12, 13].map((runId) =>
				createSubagentWorktree({ baseCwd: repo, runId, label: "worker" }),
			),
		);
		assert.equal(new Set(parallel.map((p) => p.worktreePath)).size, 4);
		assert.equal(new Set(parallel.map((p) => p.branch)).size, 4);
		const parallelClean = await Promise.all(parallel.map((p) => summarizeAndCleanupWorktree(p)));
		assert.ok(parallelClean.every((r) => !r.kept));
	} finally {
		fs.rmSync(repo, { recursive: true, force: true });
	}
});

test("pruneOrphanSubagentWorktrees removes only dead-PID clean same-host worktrees", async () => {
	const repo = makeTempRepo();
	try {
		const deadClean = await createSubagentWorktree({ baseCwd: repo, runId: 20, label: "dead-clean" });
		const deadDirty = await createSubagentWorktree({ baseCwd: repo, runId: 21, label: "dead-dirty" });
		const liveClean = await createSubagentWorktree({ baseCwd: repo, runId: 22, label: "live-clean" });
		const otherHost = await createSubagentWorktree({ baseCwd: repo, runId: 23, label: "other-host" });

		// Mark deadClean & deadDirty with a guaranteed-dead PID
		const deadPid = 999_999_999;
		for (const wt of [deadClean, deadDirty]) {
			const metaPath = path.join(wt.gitDir, OWNER_METADATA_FILE);
			const rec = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Record<string, unknown>;
			rec.pid = deadPid;
			fs.writeFileSync(metaPath, JSON.stringify(rec), "utf8");
		}
		fs.writeFileSync(path.join(deadDirty.worktreePath, "dirty.txt"), "keep me\n", "utf8");

		// Mark otherHost with dead PID but different hostname
		const otherPath = path.join(otherHost.gitDir, OWNER_METADATA_FILE);
		const otherRec = JSON.parse(fs.readFileSync(otherPath, "utf8")) as Record<string, unknown>;
		otherRec.pid = deadPid;
		otherRec.hostname = "some-other-host.invalid";
		fs.writeFileSync(otherPath, JSON.stringify(otherRec), "utf8");

		const pruned = await pruneOrphanSubagentWorktrees(repo);
		assert.equal(pruned, 1);
		assert.equal(fs.existsSync(deadClean.worktreePath), false);
		assert.equal(fs.existsSync(deadDirty.worktreePath), true);
		assert.equal(fs.existsSync(liveClean.worktreePath), true);
		assert.equal(fs.existsSync(otherHost.worktreePath), true);
	} finally {
		fs.rmSync(repo, { recursive: true, force: true });
	}
});
