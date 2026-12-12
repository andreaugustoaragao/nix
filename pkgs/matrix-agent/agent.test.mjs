import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, connect } from "node:net";
import { Queue, advisoryRequest } from "./queue.mjs";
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

test("independent room memory, isolated summaries and source links", async (t) => {
  const { open, job, now } = setup(t);
  const queue = open(),
    calls = [],
    incoming = [],
    answers = [];
  queue.backend = async (path, data) => {
    if (path === "/reply") {
      answers.push(data);
      return;
    }
    calls.push(data);
    assert.equal(data.name, "web_search");
    return JSON.stringify({
      hits: [
        { URL: "https://nixos.org/", Title: "NixOS", Excerpt: "Release notes" },
      ],
    });
  };
  queue.infer = async (opts) => {
    incoming.push(opts);
    return "ok";
  };
  for (const [i, room] of ["alerts", "alerts", "briefings"].entries()) {
    queue.admit(
      {
        ...job,
        room,
        id: "$" + i,
        root: "$" + i,
        role: room === "alerts" ? "Alerts" : "Briefings",
      },
      now,
    );
    await queue.tick(now);
  }
  assert.equal(incoming[0].db, incoming[1].db);
  assert.notEqual(incoming[0].db, incoming[2].db);
  queue.admit(
    {
      ...job,
      id: "digest:$r",
      root: "$r",
      kind: "digest",
      role: "Alerts",
      question: "search the web for should never leave",
    },
    now,
  );
  assert.equal(await queue.tick(now), false);
  await queue.tick(now, true);
  assert.equal(incoming.at(-1).automatic, true);
  assert.equal(answers.at(-1).edit, "$r");
  assert.equal(calls.length, 0);
  queue.admit(
    {
      ...job,
      id: "$web",
      role: "Alerts",
      question: "Can you search the web for NixOS release notes?",
    },
    now,
  );
  await queue.tick(now);
  assert.deepEqual(calls, [
    { name: "web_search", query: "NixOS release notes" },
  ]);
  assert.equal(answers.at(-1).sources[0].URL, "https://nixos.org/");
  assert.equal(incoming.at(-1).db, ":memory:");
  queue.db.close();
});

test("silent fallback when automatic explanation fails", async (t) => {
  const { open, job, now, sent } = setup(t);
  const queue = open();
  queue.infer = async () => {
    throw Error("offline");
  };
  queue.admit(
    { ...job, id: "digest:$r", kind: "digest", question: "[URGENT] Test" },
    now,
  );
  await queue.tick(now, true);
  await queue.tick(now + 16000, true);
  assert.equal(await queue.tick(now + 32000, true), false);
  assert.equal(sent.length, 0);
  queue.db.close();
});

test("older upgrade does not become an ongoing outage", async (t) => {
  const { open, job, now, sent } = setup(t);
  const queue = open();
  queue.backend = async (path, data) =>
    path === "/reply"
      ? sent.push(data)
      : "This update removed the Matrix assistant. The Matrix assistant is running now.";
  queue.infer = async () => "The assistant is no longer available.";
  queue.admit({ ...job, kind: "changes", question: "Explain the update" }, now);
  await queue.tick(now);
  assert.match(sent[0].answer, /running again/);
  queue.db.close();
});

test("typing follows direct questions across overlap, delivery and restart", async (t) => {
  const { open, job, now } = setup(t);
  let q = open();
  for (const kind of ["digest", "card", "watch", "stop"]) {
    q.admit({ ...job, kind, id: "$" + kind, room: "silent" }, now + 1000);
  }
  assert.deepEqual(q.typingRooms(now), []);
  q.admit(job, now);
  q.admit(job, now);
  q.admit({ ...job, id: "$second", thread: true }, now + 1);
  q.admit({ ...job, id: "$change", room: "changes", kind: "changes" }, now + 2);
  assert.deepEqual(q.typingRooms(now + 2), ["alerts", "changes"]);
  await q.tick(now);
  assert.deepEqual(q.typingRooms(now + 2), ["alerts", "changes"]);
  q.db.close();
  q = open();
  assert.deepEqual(q.typingRooms(now + 2), ["alerts", "changes"]);
  await q.tick(now + 1);
  assert.deepEqual(q.typingRooms(now + 2), ["changes"]);
  q.backend = async (path) => (path === "/tool" ? "update" : "");
  await q.tick(now + 2);
  assert.deepEqual(q.typingRooms(now + 2), []);
  q.db.close();
});

test("typing survives a retry and stops after a failure reply or stale job", async (t) => {
  const { open, job, now, sent } = setup(t);
  const q = open();
  q.admit(job, now);
  q.infer = async () => {
    throw Error("offline");
  };
  await q.tick(now);
  assert.deepEqual(q.typingRooms(now + 5000), ["alerts"]);
  await q.tick(now + 15000);
  assert.match(sent[0].answer, /unavailable/);
  assert.deepEqual(q.typingRooms(now + 15000), []);
  q.admit({ ...job, kind: "packages", id: "$new" }, now + 16000);
  assert.deepEqual(q.typingRooms(now + 16000), ["alerts"]);
  assert.deepEqual(q.typingRooms(now + 7 * 60000), []);
  q.db.close();
});

test("natural CVE questions resolve locally before isolated public summaries", async (t) => {
  const { job, open, now } = setup(t);
  const q = open();
  const request = "Find me information about the CVEs in chief-tui-opn";
  const calls = [],
    replies = [];
  q.backend = async (path, data) => {
    if (path === "/reply") {
      replies.push(data);
      return;
    }
    calls.push(data);
    return JSON.stringify({
      note: "Netwatch lists 1 CVE ID for chief-tui-opn.",
      hits: [
        {
          Title: "CVE-2024-12345",
          URL: "https://www.cve.org/CVERecord?id=CVE-2024-12345",
          Excerpt: "Sample public text",
        },
      ],
    });
  };
  q.infer = async (options) => {
    assert.equal(options.db, ":memory:");
    assert.equal(options.web, true);
    assert.match(options.question, /Sample public text/);
    assert.doesNotMatch(options.question, /chief-tui-opn/);
    return "Public summary [1].";
  };
  q.admit({ ...job, role: "Console", question: request }, now);
  await q.tick(now);
  assert.deepEqual(calls, [{ name: "cve_advisories", query: request }]);
  assert.match(replies[0].answer, /chief-tui-opn[\s\S]+Public summary/);
  assert.equal(replies[0].sources[0].Title, "CVE-2024-12345");
  q.infer = async () => {
    throw Error("busy");
  };
  q.admit(
    { ...job, kind: "changes", id: "$change", question: request },
    now + 1,
  );
  await q.tick(now + 1);
  assert.match(replies[1].answer, /couldn't summarize/);
  assert.equal(replies[1].sources.length, 1);
  q.admit(
    { ...job, kind: "digest", id: "digest:$report", question: request },
    now + 2,
  );
  await q.tick(now + 2, true);
  assert.equal(calls.length, 2);
  q.db.close();
});

test("advisory intent respects local questions and explicit public ID requests", () => {
  for (const text of [
    "Explain the CVEs on OPNsense",
    "Search the web for CVEs in chief-tui-opn",
    "What is CVE-2024-12345?",
  ])
    assert.equal(advisoryRequest(text), true, text);
  for (const text of [
    "How many CVEs are open?",
    "Find me information about CPU usage",
    "Explain the CVEs on maui using local only",
    "Don't look up CVE-2024-12345",
    "What is a CVE?",
  ])
    assert.equal(advisoryRequest(text), false, text);
});
