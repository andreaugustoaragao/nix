{
  lib,
  runCommand,
  writeShellApplication,
  python3,
  git,
  writeText,
}:

let
  hygieneScriptRaw = writeText "t3-hygiene.py" ''
    #!/usr/bin/env python3
    """Read-only diagnostic for stuck T3 Code subtasks and orphaned git worktrees.

    NEVER mutates SQLite or git state. Opens ~/.t3/userdata/statev2.sqlite strictly
    with SQLite URI mode=ro + PRAGMA query_only=ON and runs git commands with
    GIT_* stripped and GIT_OPTIONAL_LOCKS=0.
    """

    from __future__ import annotations

    import argparse
    from datetime import datetime, timezone
    import json
    import os
    from pathlib import Path
    import sqlite3
    import subprocess
    import sys
    from typing import Any


    TERMINAL_SUBAGENT_STATUSES = ("completed", "failed", "cancelled", "idle")


    def parse_iso(ts: str | None) -> datetime | None:
        if not ts or not isinstance(ts, str):
            return None
        try:
            normalized = ts.replace("Z", "+00:00")
            dt = datetime.fromisoformat(normalized)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt
        except ValueError:
            return None


    def age_hours(ts: str | None, now: datetime) -> float | None:
        dt = parse_iso(ts)
        if dt is None:
            return None
        return max(0.0, (now - dt).total_seconds() / 3600.0)


    def latest_timestamp(candidates: list[str | None]) -> str | None:
        best_dt: datetime | None = None
        best_raw: str | None = None
        for raw in candidates:
            dt = parse_iso(raw)
            if dt is not None and (best_dt is None or dt > best_dt):
                best_dt = dt
                best_raw = raw
        return best_raw


    def run_git_ro(repo: Path, args: list[str]) -> tuple[int, str]:
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        env["GIT_OPTIONAL_LOCKS"] = "0"
        proc = subprocess.run(
            ["git", "-C", str(repo), *args],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        return proc.returncode, proc.stdout


    def parse_worktree_list(output: str) -> list[dict[str, Any]]:
        entries: list[dict[str, Any]] = []
        current: dict[str, Any] = {}
        for raw_line in output.splitlines():
            line = raw_line.strip()
            if not line:
                if current:
                    entries.append(current)
                    current = {}
                continue
            key, _, val = line.partition(" ")
            if key in {"bare", "detached", "locked", "prunable"}:
                current[key] = True if not val else val
            else:
                current[key] = val
        if current:
            entries.append(current)
        return entries


    def table_columns(conn: sqlite3.Connection, table_name: str) -> set[str]:
        return {
            row["name"]
            for row in conn.execute(f"PRAGMA table_info({table_name})").fetchall()
        }


    def inspect_sqlite(
        db_path: Path, stale_hours: float, show_all: bool, now: datetime
    ) -> dict[str, Any]:
        result: dict[str, Any] = {
            "db_path": str(db_path),
            "exists": db_path.exists(),
            "projects": [],
            "stale_subagents": [],
            "active_subagents": [],
            "stale_runs": [],
            "active_runs": [],
            "error": None,
        }
        if not db_path.exists():
            result["error"] = f"Database not found: {db_path}"
            return result

        try:
            uri = db_path.resolve().as_uri() + "?mode=ro"
        except (OSError, ValueError) as exc:
            result["error"] = f"Failed to build read-only SQLite URI for {db_path}: {exc}"
            return result

        conn: sqlite3.Connection | None = None
        try:
            conn = sqlite3.connect(uri, uri=True, timeout=2.0)
            conn.execute("PRAGMA query_only=ON")
            conn.row_factory = sqlite3.Row

            tables = {
                row["name"]
                for row in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'"
                ).fetchall()
            }

            if "projection_projects" in tables:
                for row in conn.execute(
                    "SELECT project_id, title, workspace_root FROM projection_projects WHERE deleted_at IS NULL"
                ).fetchall():
                    result["projects"].append(
                        {
                            "project_id": row["project_id"],
                            "title": row["title"],
                            "workspace_root": row["workspace_root"],
                        }
                    )

            thread_titles: dict[str, str] = {}
            if "orchestration_v2_projection_threads" in tables:
                for row in conn.execute(
                    "SELECT thread_id, title FROM orchestration_v2_projection_threads"
                ).fetchall():
                    thread_titles[row["thread_id"]] = row["title"]

            if "orchestration_v2_projection_subagents" in tables:
                placeholders = ", ".join("?" for _ in TERMINAL_SUBAGENT_STATUSES)
                rows = conn.execute(
                    f"""
                    SELECT subagent_id, thread_id, run_id, provider, provider_instance_id,
                           child_thread_id, origin, status, started_at, updated_at, payload_json
                    FROM orchestration_v2_projection_subagents
                    WHERE status NOT IN ({placeholders})
                    ORDER BY updated_at ASC
                    """,
                    TERMINAL_SUBAGENT_STATUSES,
                ).fetchall()
                for row in rows:
                    payload: dict[str, Any] = {}
                    try:
                        payload = json.loads(row["payload_json"] or "{}")
                    except json.JSONDecodeError:
                        pass
                    ref_ts = row["updated_at"] or row["started_at"]
                    hrs = age_hours(ref_ts, now)
                    is_stale = hrs is not None and hrs >= stale_hours
                    origin = row["origin"] or ""
                    rec = (
                        f"Use T3 MCP `task_cancel` for childThreadId/taskId `{row['child_thread_id'] or row['subagent_id']}` "
                        f"from parent thread `{row['thread_id']}` (never edit statev2.sqlite directly)."
                        if origin == "app_owned"
                        else f"Inspect parent thread `{row['thread_id']}` via `t3_thread_read` and settle with `t3_thread_organize` if finished."
                    )
                    entry = {
                        "subagent_id": row["subagent_id"],
                        "child_thread_id": row["child_thread_id"],
                        "parent_thread_id": row["thread_id"],
                        "parent_title": thread_titles.get(row["thread_id"], ""),
                        "provider_instance_id": row["provider_instance_id"] or row["provider"],
                        "origin": origin,
                        "status": row["status"],
                        "title": payload.get("title") or "",
                        "started_at": row["started_at"],
                        "updated_at": row["updated_at"],
                        "age_hours": round(hrs, 2) if hrs is not None else None,
                        "stale": is_stale,
                        "recommended_action": rec,
                    }
                    result["active_subagents"].append(entry)
                    if is_stale or show_all:
                        if is_stale:
                            result["stale_subagents"].append(entry)

            if "orchestration_v2_projection_runs" in tables:
                run_cols = table_columns(conn, "orchestration_v2_projection_runs")
                select_cols = [
                    "run_id",
                    "thread_id",
                    "provider",
                    "provider_instance_id",
                    "status",
                    "requested_at",
                ]
                optional_run_cols = [
                    c
                    for c in ("updated_at", "last_activity_at", "started_at", "payload_json")
                    if c in run_cols
                ]
                select_cols.extend(optional_run_cols)

                node_activity_by_run: dict[str, str] = {}
                if "orchestration_v2_projection_nodes" in tables:
                    node_cols = table_columns(conn, "orchestration_v2_projection_nodes")
                    ts_exprs = [
                        f"MAX({col})"
                        for col in ("updated_at", "completed_at", "started_at")
                        if col in node_cols
                    ]
                    if "run_id" in node_cols and ts_exprs:
                        node_query = (
                            f"SELECT run_id, {', '.join(ts_exprs)} "
                            "FROM orchestration_v2_projection_nodes "
                            "WHERE run_id IS NOT NULL GROUP BY run_id"
                        )
                        for nrow in conn.execute(node_query).fetchall():
                            best = latest_timestamp([nrow[i] for i in range(1, len(nrow))])
                            if best is not None:
                                node_activity_by_run[nrow[0]] = best

                rows = conn.execute(
                    f"""
                    SELECT {", ".join(select_cols)}
                    FROM orchestration_v2_projection_runs
                    WHERE status = 'running'
                    ORDER BY requested_at ASC
                    """
                ).fetchall()
                for row in rows:
                    candidates: list[str | None] = [row["requested_at"]]
                    for col in ("updated_at", "last_activity_at", "started_at"):
                        if col in optional_run_cols:
                            candidates.append(row[col])
                    if "payload_json" in optional_run_cols and row["payload_json"]:
                        try:
                            run_payload = json.loads(row["payload_json"])
                            if isinstance(run_payload, dict):
                                for key in ("updatedAt", "lastActivityAt", "startedAt"):
                                    candidates.append(run_payload.get(key))
                        except json.JSONDecodeError:
                            pass
                    if row["run_id"] in node_activity_by_run:
                        candidates.append(node_activity_by_run[row["run_id"]])

                    activity_ts = latest_timestamp(candidates) or row["requested_at"]
                    hrs = age_hours(activity_ts, now)
                    is_stale = hrs is not None and hrs >= stale_hours
                    entry = {
                        "run_id": row["run_id"],
                        "thread_id": row["thread_id"],
                        "thread_title": thread_titles.get(row["thread_id"], ""),
                        "provider_instance_id": row["provider_instance_id"] or row["provider"],
                        "status": row["status"],
                        "requested_at": row["requested_at"],
                        "last_activity_at": activity_ts,
                        "age_hours": round(hrs, 2) if hrs is not None else None,
                        "stale": is_stale,
                        "recommended_action": (
                            f"Inspect thread `{row['thread_id']}` via `t3_thread_read`; cancel stuck child tasks with `task_cancel` "
                            "or settle via `t3_thread_organize`."
                        ),
                    }
                    result["active_runs"].append(entry)
                    if is_stale:
                        result["stale_runs"].append(entry)
        except sqlite3.Error as exc:
            result["error"] = f"SQLite read-only inspection failed ({uri}): {exc}"
        finally:
            if conn is not None:
                try:
                    conn.close()
                except sqlite3.Error:
                    pass

        return result


    def inspect_worktrees(
        repos: list[Path], stale_hours: float, now: datetime
    ) -> list[dict[str, Any]]:
        findings: list[dict[str, Any]] = []
        seen_repos: set[Path] = set()

        for repo in repos:
            try:
                resolved = repo.resolve()
            except OSError:
                continue
            if resolved in seen_repos or not resolved.is_dir():
                continue
            rc, out = run_git_ro(resolved, ["worktree", "list", "--porcelain"])
            if rc != 0:
                continue
            seen_repos.add(resolved)
            entries = parse_worktree_list(out)
            if len(entries) <= 1:
                continue

            main_wt = entries[0].get("worktree", "")
            for wt in entries[1:]:
                wt_path_str = wt.get("worktree", "")
                if not wt_path_str:
                    continue
                wt_path = Path(wt_path_str)
                prunable = bool(wt.get("prunable")) or not wt_path.exists()
                branch = wt.get("branch", "(detached)")
                head = wt.get("HEAD", "")[:7]
                dirty_count = 0
                commit_age_hrs: float | None = None
                activity_age_hrs: float | None = None

                if not prunable:
                    rc_st, st_out = run_git_ro(wt_path, ["status", "--porcelain"])
                    if rc_st == 0:
                        dirty_count = len([ln for ln in st_out.splitlines() if ln.strip()])

                    candidate_ts: list[float] = []
                    rc_ts, ts_out = run_git_ro(wt_path, ["log", "-1", "--format=%ct"])
                    if rc_ts == 0 and ts_out.strip().isdigit():
                        commit_ts = float(int(ts_out.strip()))
                        candidate_ts.append(commit_ts)
                        commit_dt = datetime.fromtimestamp(commit_ts, tz=timezone.utc)
                        commit_age_hrs = round(
                            max(0.0, (now - commit_dt).total_seconds() / 3600.0), 2
                        )

                    rc_gd, gd_out = run_git_ro(wt_path, ["rev-parse", "--git-dir"])
                    if rc_gd == 0 and gd_out.strip():
                        gd_path = Path(gd_out.strip())
                        if not gd_path.is_absolute():
                            try:
                                gd_path = (wt_path / gd_path).resolve()
                            except OSError:
                                gd_path = wt_path / gd_path
                        for meta_name in ("index", "HEAD"):
                            meta_path = gd_path / meta_name
                            try:
                                if meta_path.exists():
                                    candidate_ts.append(meta_path.stat().st_mtime)
                            except OSError:
                                pass

                    if candidate_ts:
                        latest_dt = datetime.fromtimestamp(max(candidate_ts), tz=timezone.utc)
                        activity_age_hrs = round(
                            max(0.0, (now - latest_dt).total_seconds() / 3600.0), 2
                        )

                is_t3_wt = "/.t3/worktrees/" in wt_path_str
                is_stale = prunable or (
                    activity_age_hrs is not None and activity_age_hrs >= stale_hours
                )

                if prunable:
                    action = f"git -C {main_wt} worktree prune"
                elif dirty_count > 0:
                    action = (
                        f"Inspect {dirty_count} uncommitted change(s) first: "
                        f"`git -C {wt_path_str} status --short && git -C {wt_path_str} diff --stat`; "
                        f"after integrating/discarding, run `git -C {main_wt} worktree remove {wt_path_str}`."
                    )
                else:
                    action = f"Clean worktree — safe to remove if no active thread uses it: `git -C {main_wt} worktree remove {wt_path_str}`"

                findings.append(
                    {
                        "repo": str(main_wt),
                        "worktree": wt_path_str,
                        "branch": branch,
                        "head": head,
                        "is_t3_worktree": is_t3_wt,
                        "prunable": prunable,
                        "dirty_files": dirty_count,
                        "activity_age_hours": activity_age_hrs,
                        "commit_age_hours": commit_age_hrs,
                        "stale": is_stale,
                        "recommended_action": action,
                    }
                )

        return findings


    def render_text(
        db_report: dict[str, Any],
        worktrees: list[dict[str, Any]],
        stale_hours: float,
        show_all: bool,
    ) -> str:
        lines: list[str] = []
        lines.append(
            f"t3-hygiene (read-only, stale threshold: {stale_hours:g}h, db: {db_report['db_path']})"
        )
        if db_report["error"]:
            lines.append(f"  [!] SQLite warning: {db_report['error']}")

        subagents = (
            db_report["active_subagents"] if show_all else db_report["stale_subagents"]
        )
        lines.append(
            f"\n== Delegated / Non-Terminal Subagents (stale={len(db_report['stale_subagents'])}, total_active={len(db_report['active_subagents'])}) =="
        )
        if not subagents:
            lines.append("  None.")
        for s in subagents:
            tag = "STALE" if s["stale"] else "ACTIVE"
            lines.append(
                f"  [{tag}] {s['status']} ({s['age_hours']}h) provider={s['provider_instance_id']} origin={s['origin']}"
            )
            if s["title"]:
                lines.append(f"    title:  {s['title']}")
            lines.append(f"    id:     {s['subagent_id']}")
            lines.append(f"    parent: {s['parent_thread_id']} ({s['parent_title']})")
            lines.append(f"    action: {s['recommended_action']}")

        runs = db_report["active_runs"] if show_all else db_report["stale_runs"]
        lines.append(
            f"\n== Running Orchestration Runs (stale={len(db_report['stale_runs'])}, total_running={len(db_report['active_runs'])}) =="
        )
        if not runs:
            lines.append("  None.")
        for r in runs:
            tag = "STALE" if r["stale"] else "ACTIVE"
            lines.append(
                f"  [{tag}] {r['status']} ({r['age_hours']}h) provider={r['provider_instance_id']} thread={r['thread_id']}"
            )
            if r["thread_title"]:
                lines.append(f"    title:  {r['thread_title']}")
            lines.append(f"    action: {r['recommended_action']}")

        shown_wts = worktrees if show_all else [w for w in worktrees if w["stale"] or w["is_t3_worktree"]]
        lines.append(f"\n== Linked / T3 Git Worktrees ({len(shown_wts)} shown, {len(worktrees)} total) ==")
        if not shown_wts:
            lines.append("  None.")
        for w in shown_wts:
            flags = []
            if w["prunable"]:
                flags.append("PRUNABLE")
            if w["dirty_files"] > 0:
                flags.append(f"DIRTY({w['dirty_files']})")
            if w["stale"]:
                flags.append("STALE")
            if w["is_t3_worktree"]:
                flags.append("T3")
            badge = ",".join(flags) if flags else "CLEAN"
            lines.append(
                f"  [{badge}] {w['worktree']}  branch={w['branch']} head={w['head']} age={w['activity_age_hours']}h"
            )
            lines.append(f"    action: {w['recommended_action']}")

        return "\n".join(lines)


    def main() -> int:
        parser = argparse.ArgumentParser(
            prog="t3-hygiene",
            description="Strictly read-only diagnostic for stuck T3 Code subtasks (>24h) and orphaned git worktrees.",
        )
        parser.add_argument(
            "--db",
            default=str(Path.home() / ".t3" / "userdata" / "statev2.sqlite"),
            help="Path to T3 Code statev2.sqlite (opened strictly read-only)",
        )
        parser.add_argument(
            "--stale-hours",
            type=float,
            default=24.0,
            help="Hours before an active subagent, run, or worktree is flagged stale (default: 24)",
        )
        parser.add_argument(
            "--repo",
            action="append",
            default=[],
            help="Additional git repository path to inspect for linked worktrees (repeatable)",
        )
        parser.add_argument(
            "--all",
            action="store_true",
            help="Include non-stale active subagents/runs and all linked worktrees",
        )
        parser.add_argument(
            "--dry-run",
            action="store_true",
            help="Explicit no-op flag (t3-hygiene is always strictly read-only)",
        )
        parser.add_argument(
            "--json",
            action="store_true",
            help="Emit machine-readable JSON output",
        )
        args = parser.parse_args()

        now = datetime.now(timezone.utc)
        db_report = inspect_sqlite(Path(args.db), args.stale_hours, args.all, now)

        repos: list[Path] = [Path(r) for r in args.repo]
        for proj in db_report["projects"]:
            root = proj.get("workspace_root")
            if root:
                repos.append(Path(root))

        # Also discover git common repos for any worktrees under ~/.t3/worktrees/.
        t3_wt_root = Path.home() / ".t3" / "worktrees"
        if t3_wt_root.is_dir():
            for git_marker in t3_wt_root.glob("*/*/.git"):
                wt_dir = git_marker.parent
                rc, common = run_git_ro(wt_dir, ["rev-parse", "--git-common-dir"])
                if rc == 0 and common.strip():
                    common_path = Path(common.strip())
                    if not common_path.is_absolute():
                        common_path = (wt_dir / common_path).resolve()
                    if common_path.name == ".git":
                        repos.append(common_path.parent)

        worktrees = inspect_worktrees(repos, args.stale_hours, now)

        if args.json:
            print(
                json.dumps(
                    {
                        "stale_hours": args.stale_hours,
                        "read_only": True,
                        "sqlite": db_report,
                        "worktrees": worktrees,
                    },
                    indent=2,
                )
            )
        else:
            print(render_text(db_report, worktrees, args.stale_hours, args.all))

        return 0


    if __name__ == "__main__":
        sys.exit(main())
  '';

  # Syntax-check the Python script at build time without overriding
  # writeShellApplication's built-in shellcheck checkPhase.
  hygieneScript = runCommand "t3-hygiene-checked.py" { } ''
    ${python3}/bin/python3 -m py_compile ${hygieneScriptRaw}
    cp ${hygieneScriptRaw} "$out"
  '';
in
writeShellApplication {
  name = "t3-hygiene";

  runtimeInputs = [
    python3
    git
  ];

  text = ''
    exec python3 ${hygieneScript} "$@"
  '';

  meta = {
    description = "Read-only diagnostic for stuck T3 Code subtasks and orphaned git worktrees";
    license = lib.licenses.mit;
    mainProgram = "t3-hygiene";
    platforms = lib.platforms.unix;
  };
}
