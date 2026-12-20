/**
 * Shared deterministic git worktree utilities for Pi extensions.
 *
 * - Zero-subprocess fast FS topology detection (`detectWorktreeTopologySync`)
 *   for hot paths (`safety-net`, `usage-footer`, `session-search`, `worktree-context`).
 * - Serialized, fail-closed subagent worktree lifecycle (`createSubagentWorktree`,
 *   `summarizeAndCleanupWorktree`, `pruneOrphanSubagentWorktrees`).
 */

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const OWNER_METADATA_FILE = "pi-worktree-owner.json";
export const WORKTREES_DIR_NAME = ".worktrees";

export interface WorktreeTopology {
	/** True only for linked git worktrees (never true for submodules or main checkouts). */
	isLinkedWorktree: boolean;
	/** Canonical root of the current checkout / linked worktree. */
	worktreeRoot: string;
	/** Canonical root of the main checkout, or null for bare repos / --separate-git-dir. */
	mainRepoRoot: string | null;
	/** Canonical git directory for this checkout (.git or .git/worktrees/<name>). */
	gitDir: string;
	/** Canonical shared git common directory. */
	gitCommonDir: string;
	/** Active branch name, or null when detached HEAD / unreadable. */
	branch: string | null;
	/** Basename of worktreeRoot (useful as a compact badge when linked). */
	slug: string;
}

export interface WorktreeOwnerRecord {
	pid: number;
	hostname: string;
	runId: number;
	createdAt: string;
	baseSha: string;
	branch: string;
	worktreePath: string;
}

export interface CreatedSubagentWorktree {
	worktreePath: string;
	/** Effective cwd inside worktreePath preserving any subdirectory offset from baseCwd. */
	effectiveCwd: string;
	mainRepoRoot: string;
	gitCommonDir: string;
	gitDir: string;
	branch: string;
	baseSha: string;
	slug: string;
}

export interface SubagentWorktreeOutcome {
	worktreePath: string;
	branch: string;
	kept: boolean;
	commitCount: number;
	dirtyCount: number;
	diffStat?: string;
	commitSummary?: string;
	/** Set if cleanup/status probing hit an error and failed closed (kept the worktree). */
	warning?: string;
}

export function resolveGitBin(): string {
	return process.env.PI_GIT_BIN?.trim() || "git";
}

function safeRealpathSync(target: string): string {
	try {
		return fs.realpathSync(target);
	} catch {
		return path.resolve(target);
	}
}

/**
 * Resolve `rawPath` relative to `cwd` (stripping leading `@` and expanding `~`),
 * dereferencing symlinks starting from the target path itself (falling back to
 * the nearest existing ancestor when the target does not yet exist).
 */
export function resolveRealishPath(rawPath: string, cwd: string): string {
	const cleaned = rawPath.trim().replace(/^@+/, "");
	const home = os.homedir();
	let abs: string;
	if (cleaned === "~") {
		abs = home;
	} else if (cleaned.startsWith("~/")) {
		abs = path.join(home, cleaned.slice(2));
	} else {
		abs = path.resolve(cwd, cleaned);
	}

	const trailing: string[] = [];
	let cursor = abs;
	while (true) {
		try {
			const real = fs.realpathSync(cursor);
			return trailing.length > 0 ? path.join(real, ...trailing.reverse()) : real;
		} catch {
			const parent = path.dirname(cursor);
			if (parent === cursor) return abs;
			trailing.push(path.basename(cursor));
			cursor = parent;
		}
	}
}

/** True when `target` equals `root` or is strictly inside `root`. */
export function isPathWithin(target: string, root: string): boolean {
	const rel = path.relative(root, target);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** True when `target` is strictly inside `root` (not equal to `root`). */
export function isPathStrictlyWithin(target: string, root: string): boolean {
	const rel = path.relative(root, target);
	return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function readBranchFromHeadFile(gitDir: string): string | null {
	try {
		const raw = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
		if (raw.startsWith("ref: refs/heads/")) {
			return raw.slice("ref: refs/heads/".length).trim() || null;
		}
		// Detached HEAD (raw commit SHA) or non-branch ref.
		return null;
	} catch {
		return null;
	}
}

function deriveMainRepoRoot(gitCommonDir: string): string | null {
	if (path.basename(gitCommonDir) !== ".git") return null;
	const candidate = path.dirname(gitCommonDir);
	try {
		const st = fs.statSync(path.join(candidate, ".git"));
		if (st.isDirectory()) {
			return safeRealpathSync(candidate);
		}
	} catch {
		// Bare repo or --separate-git-dir.
	}
	return null;
}

/**
 * Zero-subprocess filesystem detector for git worktree topology.
 * Walks upward from `startDir` looking for `.git`.
 */
export function detectWorktreeTopologySync(startDir: string): WorktreeTopology | null {
	if (!startDir) return null;
	let dir = resolveRealishPath(startDir, process.cwd());
	try {
		const st = fs.statSync(dir);
		if (!st.isDirectory()) dir = path.dirname(dir);
	} catch {
		// Directory may not exist (e.g. deleted worktree in session-search).
		return null;
	}

	while (true) {
		const dotGit = path.join(dir, ".git");
		let st: fs.Stats | undefined;
		try {
			st = fs.lstatSync(dotGit);
		} catch {
			st = undefined;
		}

		if (st) {
			const worktreeRoot = safeRealpathSync(dir);
			if (st.isDirectory()) {
				const gitDir = safeRealpathSync(dotGit);
				return {
					isLinkedWorktree: false,
					worktreeRoot,
					mainRepoRoot: worktreeRoot,
					gitDir,
					gitCommonDir: gitDir,
					branch: readBranchFromHeadFile(gitDir),
					slug: path.basename(worktreeRoot),
				};
			}

			if (st.isFile()) {
				let content: string;
				try {
					content = fs.readFileSync(dotGit, "utf8");
				} catch {
					return null;
				}
				const match = /^gitdir:\s*(.+)$/m.exec(content);
				if (!match) return null;
				const rawGitDir = match[1]!.replace(/\r?\n$/, "").trim();
				const gitDir = safeRealpathSync(path.resolve(worktreeRoot, rawGitDir));

				// Distinguish linked worktrees from git submodules:
				// Linked worktrees have BOTH `<gitDir>/commondir` and `<gitDir>/gitdir`,
				// and live under `<gitCommonDir>/worktrees/<name>`.
				const commonDirFile = path.join(gitDir, "commondir");
				const backRefFile = path.join(gitDir, "gitdir");
				if (fs.existsSync(commonDirFile) && fs.existsSync(backRefFile)) {
					let rawCommon: string;
					try {
						rawCommon = fs.readFileSync(commonDirFile, "utf8").replace(/\r?\n$/, "").trim();
					} catch {
						return null;
					}
					const gitCommonDir = safeRealpathSync(path.resolve(gitDir, rawCommon));
					const isLinked =
						gitDir !== gitCommonDir &&
						safeRealpathSync(path.dirname(gitDir)) === safeRealpathSync(path.join(gitCommonDir, "worktrees"));
					const mainRepoRoot = deriveMainRepoRoot(gitCommonDir);
					return {
						isLinkedWorktree: isLinked,
						worktreeRoot,
						mainRepoRoot,
						gitDir,
						gitCommonDir,
						branch: readBranchFromHeadFile(gitDir),
						slug: path.basename(worktreeRoot),
					};
				}

				// Submodule or --separate-git-dir checkout (not a linked worktree).
				return {
					isLinkedWorktree: false,
					worktreeRoot,
					mainRepoRoot: worktreeRoot,
					gitDir,
					gitCommonDir: gitDir,
					branch: readBranchFromHeadFile(gitDir),
					slug: path.basename(worktreeRoot),
				};
			}
		}

		const parent = path.dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

/**
 * Check whether a target path is an allowed destination for `git worktree add/move`:
 * strictly inside `<mainRepoRoot>/.worktrees/`, or strictly inside `os.tmpdir()` or `/tmp`.
 */
export function isAllowedWorktreeDestination(targetPath: string, mainRepoRoot: string | null): boolean {
	if (mainRepoRoot) {
		const repoWorktrees = path.join(mainRepoRoot, WORKTREES_DIR_NAME);
		if (isPathStrictlyWithin(targetPath, repoWorktrees)) return true;
	}
	const allowedTmpRoots = new Set<string>([safeRealpathSync(os.tmpdir())]);
	if (fs.existsSync("/tmp")) {
		allowedTmpRoots.add(safeRealpathSync("/tmp"));
	}
	for (const tmpRoot of allowedTmpRoots) {
		if (isPathStrictlyWithin(targetPath, tmpRoot)) return true;
	}
	return false;
}

/** Sanitize a user/agent-supplied label into a safe, lowercase git branch/path slug. */
export function sanitizeWorktreeSlug(raw: string): string {
	const cleaned = raw
		.toLowerCase()
		.replace(/^[^a-z0-9]+/, "")
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 32);
	return cleaned || "task";
}

// Per-gitCommonDir async mutex to serialize mutating git worktree/ref/exclude ops.
const repoLocks = new Map<string, Promise<void>>();

export async function withRepoLock<T>(gitCommonDir: string, fn: () => Promise<T>): Promise<T> {
	const prev = repoLocks.get(gitCommonDir) ?? Promise.resolve();
	let release!: () => void;
	const next = new Promise<void>((resolve) => {
		release = resolve;
	});
	const chained = prev.then(() => next);
	repoLocks.set(gitCommonDir, chained);
	await prev;
	try {
		return await fn();
	} finally {
		release();
		if (repoLocks.get(gitCommonDir) === chained) {
			repoLocks.delete(gitCommonDir);
		}
	}
}

/** Idempotently ensure `.worktrees/` is listed in `<gitCommonDir>/info/exclude`. */
export function ensureWorktreesExcluded(gitCommonDir: string): void {
	const infoDir = path.join(gitCommonDir, "info");
	fs.mkdirSync(infoDir, { recursive: true });
	const excludeFile = path.join(infoDir, "exclude");
	let existing = "";
	try {
		existing = fs.readFileSync(excludeFile, "utf8");
	} catch {
		existing = "";
	}
	const lines = existing.split(/\r?\n/).map((line) => line.trim());
	if (lines.includes(".worktrees/") || lines.includes(".worktrees")) return;
	const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
	fs.appendFileSync(excludeFile, `${prefix}.worktrees/\n`, "utf8");
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
	const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
	fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
	fs.renameSync(tmpPath, filePath);
}

async function runGit(args: readonly string[], cwd: string, timeoutMs = 15_000): Promise<string> {
	const { stdout } = await execFileAsync(resolveGitBin(), [...args], {
		cwd,
		encoding: "utf8",
		timeout: timeoutMs,
		maxBuffer: 4 * 1024 * 1024,
	});
	return stdout;
}

export async function createSubagentWorktree(options: {
	baseCwd: string;
	runId: number;
	label?: string;
	baseRef?: string;
}): Promise<CreatedSubagentWorktree> {
	const topo = detectWorktreeTopologySync(options.baseCwd);
	if (!topo || !topo.mainRepoRoot) {
		throw new Error(`Cannot create subagent worktree: "${options.baseCwd}" is not inside a standard git repository.`);
	}
	const baseRef = options.baseRef?.trim() || "HEAD";
	if (baseRef.startsWith("-")) {
		throw new Error(`Invalid worktree baseRef "${baseRef}": must not start with "-".`);
	}

	const baseSha = (
		await runGit(["--no-optional-locks", "rev-parse", "--verify", `${baseRef}^{commit}`], topo.worktreeRoot)
	).trim();
	if (!baseSha) {
		throw new Error(`Could not resolve base commit "${baseRef}".`);
	}

	const nonce = randomBytes(3).toString("hex");
	const labelSlug = sanitizeWorktreeSlug(options.label || "worker");
	const slug = `subagent-${nonce}-${options.runId}-${labelSlug}`;
	const branch = `wt/${slug}`;
	const worktreesParent = path.join(topo.mainRepoRoot, WORKTREES_DIR_NAME);
	const worktreePath = path.join(worktreesParent, slug);

	const relSubdir = path.relative(topo.worktreeRoot, resolveRealishPath(options.baseCwd, process.cwd()));

	await withRepoLock(topo.gitCommonDir, async () => {
		ensureWorktreesExcluded(topo.gitCommonDir);
		fs.mkdirSync(worktreesParent, { recursive: true });
		await runGit(["worktree", "add", "-b", branch, worktreePath, baseSha], topo.mainRepoRoot!);
	});

	const createdTopo = detectWorktreeTopologySync(worktreePath);
	const gitDir = createdTopo?.gitDir ?? path.join(topo.gitCommonDir, "worktrees", slug);

	const owner: WorktreeOwnerRecord = {
		pid: process.pid,
		hostname: os.hostname(),
		runId: options.runId,
		createdAt: new Date().toISOString(),
		baseSha,
		branch,
		worktreePath: safeRealpathSync(worktreePath),
	};
	try {
		writeJsonAtomic(path.join(gitDir, OWNER_METADATA_FILE), owner);
	} catch {
		// Best-effort metadata; worktree itself is already created.
	}

	const realWorktreePath = safeRealpathSync(worktreePath);
	const candidateSubdir = relSubdir && !relSubdir.startsWith("..") ? path.join(realWorktreePath, relSubdir) : realWorktreePath;
	const effectiveCwd = fs.existsSync(candidateSubdir) ? candidateSubdir : realWorktreePath;

	return {
		worktreePath: realWorktreePath,
		effectiveCwd,
		mainRepoRoot: topo.mainRepoRoot,
		gitCommonDir: topo.gitCommonDir,
		gitDir,
		branch,
		baseSha,
		slug,
	};
}

/**
 * Inspect a subagent worktree after run completion.
 * - If clean and 0 commits ahead of `baseSha`: removes worktree and deletes branch.
 * - If dirty, has commits, OR any git probe fails: fails closed and keeps the worktree.
 */
export async function summarizeAndCleanupWorktree(
	created: CreatedSubagentWorktree,
): Promise<SubagentWorktreeOutcome> {
	if (!fs.existsSync(created.worktreePath)) {
		return {
			worktreePath: created.worktreePath,
			branch: created.branch,
			kept: false,
			commitCount: 0,
			dirtyCount: 0,
		};
	}

	let dirtyCount = 0;
	let commitCount = 0;
	try {
		const statusOut = await runGit(["--no-optional-locks", "status", "--porcelain=v1"], created.worktreePath);
		const statusLines = statusOut
			.split(/\r?\n/)
			.map((l) => l.trimEnd())
			.filter((l) => l.length > 0);
		dirtyCount = statusLines.length;

		const revCountOut = await runGit(
			["--no-optional-locks", "rev-list", "--count", `${created.baseSha}..HEAD`],
			created.worktreePath,
		);
		const parsed = Number.parseInt(revCountOut.trim(), 10);
		if (!Number.isFinite(parsed) || parsed < 0) {
			throw new Error(`Unexpected rev-list count: "${revCountOut.trim()}"`);
		}
		commitCount = parsed;
	} catch (err) {
		return {
			worktreePath: created.worktreePath,
			branch: created.branch,
			kept: true,
			commitCount,
			dirtyCount,
			warning: `Kept worktree (status/commit probe failed): ${err instanceof Error ? err.message : String(err)}`,
		};
	}

	if (dirtyCount === 0 && commitCount === 0) {
		try {
			await withRepoLock(created.gitCommonDir, async () => {
				await runGit(["worktree", "remove", "--force", created.worktreePath], created.mainRepoRoot);
				try {
					await runGit(["branch", "-D", created.branch], created.mainRepoRoot);
				} catch {
					// Branch may already have been deleted/renamed by the subagent.
				}
			});
			return {
				worktreePath: created.worktreePath,
				branch: created.branch,
				kept: false,
				commitCount: 0,
				dirtyCount: 0,
			};
		} catch (err) {
			return {
				worktreePath: created.worktreePath,
				branch: created.branch,
				kept: true,
				commitCount: 0,
				dirtyCount: 0,
				warning: `Clean worktree could not be auto-removed: ${err instanceof Error ? err.message : String(err)}`,
			};
		}
	}

	let diffStat: string | undefined;
	let commitSummary: string | undefined;
	try {
		const rawDiff = await runGit(["--no-optional-locks", "diff", "--stat", created.baseSha], created.worktreePath);
		const trimmed = rawDiff.trim();
		if (trimmed) diffStat = trimmed.slice(0, 2000);
	} catch {
		// Ignore diff stat error.
	}
	if (commitCount > 0) {
		try {
			const rawLog = await runGit(
				["--no-optional-locks", "log", "--oneline", "-n", "10", `${created.baseSha}..HEAD`],
				created.worktreePath,
			);
			const trimmed = rawLog.trim();
			if (trimmed) commitSummary = trimmed.slice(0, 1500);
		} catch {
			// Ignore log error.
		}
	}

	return {
		worktreePath: created.worktreePath,
		branch: created.branch,
		kept: true,
		commitCount,
		dirtyCount,
		diffStat,
		commitSummary,
	};
}

function isPidDead(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 1) return false;
	try {
		process.kill(pid, 0);
		return false;
	} catch (err) {
		const code = (err as { code?: string } | undefined)?.code;
		// Only ESRCH confirms the PID does not exist; EPERM means it exists under another UID.
		return code === "ESRCH";
	}
}

/**
 * Best-effort orphan cleanup: removes clean, 0-commit subagent worktrees whose owning
 * Pi process on the same host is confirmed dead (`ESRCH`). Never deletes dirty or committed worktrees.
 */
export async function pruneOrphanSubagentWorktrees(cwd: string): Promise<number> {
	const topo = detectWorktreeTopologySync(cwd);
	if (!topo || !topo.mainRepoRoot) return 0;

	const worktreesMetaDir = path.join(topo.gitCommonDir, "worktrees");
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(worktreesMetaDir, { withFileTypes: true });
	} catch {
		return 0;
	}

	const localHost = os.hostname();
	let pruned = 0;

	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const metaDir = path.join(worktreesMetaDir, entry.name);
		const ownerPath = path.join(metaDir, OWNER_METADATA_FILE);
		if (!fs.existsSync(ownerPath)) continue;

		let owner: WorktreeOwnerRecord;
		try {
			const parsed = JSON.parse(fs.readFileSync(ownerPath, "utf8")) as Partial<WorktreeOwnerRecord>;
			if (
				typeof parsed.pid !== "number" ||
				typeof parsed.hostname !== "string" ||
				typeof parsed.baseSha !== "string" ||
				typeof parsed.branch !== "string" ||
				typeof parsed.worktreePath !== "string"
			) {
				continue;
			}
			owner = parsed as WorktreeOwnerRecord;
		} catch {
			continue;
		}

		if (owner.hostname !== localHost) continue;
		if (!isPidDead(owner.pid)) continue;
		if (!isPathStrictlyWithin(owner.worktreePath, path.join(topo.mainRepoRoot, WORKTREES_DIR_NAME))) {
			continue;
		}

		const outcome = await summarizeAndCleanupWorktree({
			worktreePath: owner.worktreePath,
			effectiveCwd: owner.worktreePath,
			mainRepoRoot: topo.mainRepoRoot,
			gitCommonDir: topo.gitCommonDir,
			gitDir: metaDir,
			branch: owner.branch,
			baseSha: owner.baseSha,
			slug: entry.name,
		});
		if (!outcome.kept) pruned++;
	}

	return pruned;
}
