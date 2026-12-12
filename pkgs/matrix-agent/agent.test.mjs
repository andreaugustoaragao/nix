import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, connect } from "node:net";
import { Queue } from "./queue.mjs";
import { investigate } from "./harness.mjs";

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "matrix-test-"));
  const sent = [];
  const now = Date.now();
  const job = {
    id: "$q",
    room: "alerts",
    root: "$alarm",
    kind: "ask",
    question: "What happened?",
    ts: now,
  };
  const open = () =>
    new Queue(
      dir,
      async (path, data) => {
        assert.equal(path, "/reply");
        sent.push(data);
      },
      async (options) => options.question,
    );
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, sent, now, job, open };
}
test("restart, duplicate delivery, watch and stop", async (t) => {
  const { open, now, job, sent } = setup(t);
  let queue = open();
  const watch = { ...job, kind: "watch", question: "1h Check AP" };
  queue.admit(watch, now);
  queue.admit(watch, now);
  await queue.tick(now);
  queue.db.close();
  queue = open();
  assert.equal(await queue.tick(now + 1000), false);
  await queue.tick(now + 300000);
  assert.match(sent[1].answer, /Check AP/);
  queue.admit({ ...job, id: "$stop", kind: "stop" }, now + 300001);
  await queue.tick(now + 300002);
  assert.equal(await queue.tick(now + 600000), false);
  assert.equal(sent.length, 3);
  queue.db.close();
});
test("scoped incident history, recurrence, parent and documentation", async (t) => {
  const { open, now, job, sent } = setup(t);
  const q = open();
  for (const [i, state] of ["FIRING", "RESOLVED", "FIRING"].entries()) {
    q.admit(
      {
        ...job,
        id: i === 0 ? "$alarm" : "$" + i,
        kind: "card",
        question: "[" + state + ":1] APDown (critical · upstairs)",
        ts: now + i,
      },
      now + i,
    );
  }
  await q.tick(now + 2);
  assert.match(sent[0].answer, /Recurrence/);
  q.admit(job, now + 3);
  await q.tick(now + 4);
  assert.match(sent[1].answer, /Alert header.*APDown/);
  assert.match(
    await q.lookup(job, "get_incident_history", "APDown"),
    /RESOLVED/,
  );
  assert.doesNotMatch(
    await q.lookup({ ...job, room: "other" }, "get_incident_history", "APDown"),
    /RESOLVED/,
  );
  assert.match(await q.lookup(job, "get_network_topology", ""), /tamatoa/);
  assert.match(await q.lookup(job, "search_network_docs", "dhcp"), /Dnsmasq/);
  q.db.close();
});
test("retry after unavailable inference and restart with pending reply", async (t) => {
  const { open, now, job, sent } = setup(t);
  let q = open();
  q.admit(job, now);
  q.infer = async () => {
    throw Error();
  };
  await q.tick(now);
  q.backend = async () => {
    throw Error();
  };
  await assert.rejects(q.tick(now + 16000));
  q.db.close();
  q = open();
  await q.tick(now + 17000);
  assert.match(sent[0].answer, /unavailable/);
  q.db.close();
});
test(
  "real local inference over Unix socket with tools and persisted context",
  { skip: process.env.TEST_WORKSTATION_MODEL !== "1" },
  async (t) => {
    const { dir } = setup(t);
    const socketPath = join(dir, "model.sock");
    const server = createServer((s) => {
      const up = connect(8080, "127.0.0.1");
      s.pipe(up).pipe(s);
      s.on("close", () => up.destroy());
    });
    await new Promise((resolve) => server.listen(socketPath, resolve));
    t.after(() => server.close());
    const calls = [];
    const opts = {
      db: join(dir, "session.sqlite"),
      socketPath,
      lookup: async (name) => {
        calls.push(name);
        return "Alertmanager at 09:15 UTC: APDown upstairs";
      },
    };
    const answer = await investigate({
      ...opts,
      id: "m1",
      question: "Call get_active_alerts and name the affected device.",
    });
    assert.ok(calls.includes("get_active_alerts"));
    assert.match(answer, /upstairs/i);
    assert.match(
      await investigate({
        ...opts,
        id: "m2",
        question:
          "Which device did we discuss in the preceding turn? Use memory only.",
      }),
      /upstairs/i,
    );
  },
);

test("Changes uses the selected or latest host report and permits raw inspection without inference", async (t) => {
  const { open, job, now, sent } = setup(t);
  const queue = open();
  const requests = [];
  queue.backend = async (path, data) => {
    if (path === "/reply") {
      sent.push(data);
      return;
    }
    requests.push(data);
    return "nixos-upgrade on maui removed matrix-agent";
  };
  queue.admit(
    {
      ...job,
      kind: "changes",
      question: "Summarize the last update on maui",
      root: job.id,
    },
    now,
  );
  await queue.tick(now);
  assert.equal(requests[0].host, "maui");
  assert.equal(requests[0].root, "");
  assert.match(sent[0].answer, /removed matrix-agent/);
  queue.infer = async () => {
    throw Error("model offline");
  };
  queue.admit({ ...job, id: "$details", kind: "packages" }, now + 1);
  await queue.tick(now + 2);
  assert.equal(requests[1].root, job.root);
  assert.equal(sent[1].answer, "nixos-upgrade on maui removed matrix-agent");
  queue.db.close();
});
