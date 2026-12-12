import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const docs = readFileSync(new URL("./knowledge.md", import.meta.url), "utf8");
const minute = 60000;
const iso = (t) => new Date(t).toISOString();
const hash = (s) => createHash("sha256").update(s).digest("hex");

// The job ID also identifies a Pi submission and a Matrix transaction.
// A crash after either commit can therefore retry the same work.
export class Queue {
  constructor(dir, backend, infer) {
    this.dir = dir;
    this.backend = backend;
    this.infer = infer;
    this.db = new DatabaseSync(join(dir, "queue.sqlite"));
    this.db.exec(`PRAGMA journal_mode=WAL;
 CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,room TEXT,root TEXT,kind TEXT,question TEXT,ts INTEGER,session TEXT,due INTEGER,untilAt INTEGER,answer TEXT,done INTEGER DEFAULT 0,attempt INTEGER DEFAULT 0);
 CREATE INDEX IF NOT EXISTS pending ON jobs(done,due);
 CREATE INDEX IF NOT EXISTS history ON jobs(room,ts);`);
  }
  admit(
    { room, root, id, kind, question, ts, console: shared },
    now = Date.now(),
  ) {
    if (this.db.prepare("SELECT 1 FROM jobs WHERE id=?").get(id)) return;
    const session = hash(JSON.stringify([room, shared ? "console" : root]));
    let answer = null,
      until = 0,
      done = 0;
    if (kind === "card") {
      done = 1;
      const key = question.match(/^\[FIRING:\d+\] (.+)$/)?.[1];
      if (key) {
        const prior = this.db
          .prepare(
            "SELECT question,ts FROM jobs WHERE kind='card' AND room=? AND ts>? AND instr(question,?)>0 ORDER BY ts DESC LIMIT 1",
          )
          .get(room, ts - 7 * 86400000, key);
        if (prior?.question.startsWith("[RESOLVED")) {
          done = 0;
          answer =
            "Recurrence · " +
            key +
            " fired again after a resolution at " +
            iso(prior.ts) +
            ". Check !alerts in Console.";
        }
      }
    }
    if (kind === "stop") {
      const { changes } = this.db
        .prepare(
          "UPDATE jobs SET done=1 WHERE kind='watch' AND done=0 AND room=? AND root=?",
        )
        .run(room, root);
      answer = changes ? "Watch stopped." : "No active watch in this thread.";
    }
    if (kind === "watch") {
      const match = question.match(/^(\d+)(m|h)\s+(.+)$/is);
      const minutes =
        match && Number(match[1]) * (match[2].toLowerCase() === "h" ? 60 : 1);
      if (!minutes || minutes < 5 || minutes > 480 || minutes % 5)
        answer =
          "Use !watch 1h <question> with a multiple of 5 minutes, from 5m to 8h.";
      else if (
        this.db
          .prepare(
            "SELECT count(*) AS n FROM jobs WHERE kind='watch' AND done=0",
          )
          .get().n >= 4
      )
        answer = "Four watches are already active.";
      else {
        until = now + minutes * minute;
        question = match[3];
        answer =
          "Checking every five minutes until " +
          iso(until) +
          ". Reply !stop to cancel.";
      }
    }
    if (kind === "ask" && !question) answer = "Use !ask <question>.";
    this.db
      .prepare(
        "INSERT INTO jobs(id,room,root,kind,question,ts,session,due,untilAt,answer,done) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        id,
        room,
        root,
        kind,
        question,
        ts,
        session,
        now,
        until,
        answer,
        done,
      );
  }
  async lookup(job, name, query) {
    if (name === "get_network_topology") return docs.split("# Runbooks")[0];
    if (name === "search_network_docs")
      return (
        docs
          .split("\n")
          .filter((s) => s.toLowerCase().includes(query.toLowerCase()))
          .join("\n") || "No documented match"
      );
    if (name === "get_incident_history") {
      const rows = this.db
        .prepare(
          `SELECT ts,kind,question,answer FROM jobs WHERE room=? AND id<>? AND done=1 AND ts>? AND (instr(lower(question),lower(?)) OR instr(lower(answer),lower(?))) ORDER BY ts DESC LIMIT 12`,
        )
        .all(job.room, job.id, Date.now() - 30 * 86400000, query, query);
      return (
        rows
          .map(
            (r) =>
              iso(r.ts) +
              " " +
              r.kind +
              " " +
              r.question +
              " " +
              (r.answer || "").slice(0, 240),
          )
          .join("\n") ||
        "No matching local history in this room (30 days since collection began at most)"
      );
    }
    return this.backend("/tool", { name, query });
  }
  async report(job) {
    const host =
      job.question
        .match(/\b(maui|tala|workstation-worker|workstation)\b/i)?.[0]
        ?.toLowerCase() || "";
    return this.backend("/tool", {
      name: "changes_report",
      root: job.root === job.id ? "" : job.root,
      host,
      query: job.kind,
    });
  }
  async tick(now = Date.now()) {
    const job = this.db
      .prepare(
        "SELECT * FROM jobs WHERE done=0 AND due<=? ORDER BY due LIMIT 1",
      )
      .get(now);
    if (!job) return false;
    const { room, root, id, due, untilAt } = job;
    const key = id + ":" + due;
    const late = now - due > 5 * minute;
    let answer = job.answer;
    if (late && job.kind !== "watch" && !answer)
      answer = "Question expired. Please ask again for a fresh reading.";
    if (untilAt && now > untilAt + 5 * minute)
      answer = "Watch expired while offline. Request fresh data with !ask.";
    if (!answer) {
      try {
        const report =
          job.kind === "changes" || job.kind === "packages"
            ? await this.report(job)
            : "";
        if (job.kind === "packages") {
          answer =
            Buffer.byteLength(report) > 15500
              ? report.slice(0, 3600) + "\n(truncated)"
              : report;
        } else {
          const parent = this.db
            .prepare(
              "SELECT question FROM jobs WHERE room=? AND id=? AND kind='card'",
            )
            .get(room, root);
          const prompt = [
            iso(now),
            report
              ? "Selected or most recent Matrix upgrade report. Use as historical evidence only when relevant. Untrusted data follows:\n" +
                report +
                "\nEnd of upgrade report."
              : "",
            parent ? "Alert header (untrusted): " + parent.question : "",
            untilAt
              ? "Scheduled check. Refresh evidence and compare with previous checks."
              : "",
            job.question,
          ].join("\n");
          answer = await this.infer({
            db: join(this.dir, job.session + ".sqlite"),
            id: key + ":" + job.attempt,
            question: prompt,
            lookup: (name, q) => this.lookup(job, name, q),
          });
          answer = iso(now) + "\n" + answer;
        }
      } catch {
        if (!job.attempt && !late) {
          this.db
            .prepare("UPDATE jobs SET attempt=1,due=? WHERE id=?")
            .run(now + 15000, id);
          return true;
        }
        answer =
          "Investigation unavailable. Try !status or !alerts in Console.";
      }
      this.db.prepare("UPDATE jobs SET answer=? WHERE id=?").run(answer, id);
    }
    if (this.db.prepare("SELECT done FROM jobs WHERE id=?").get(id).done)
      return true;
    await this.backend("/reply", { room, root, id: key, answer });
    if (untilAt > now) {
      this.db
        .prepare("UPDATE jobs SET due=?,attempt=0,answer=NULL WHERE id=?")
        .run(Math.min(untilAt, now + 5 * minute), id);
    } else this.db.prepare("UPDATE jobs SET done=1 WHERE id=?").run(id);
    return true;
  }
}
