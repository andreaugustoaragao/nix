import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, connect } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { Queue, advisoryRequest } from "./queue.mjs";
import { investigate, modelReady } from "./harness.mjs";
import { analyze, investigationTools } from "./analysis.mjs";

test("bounded previews and full data stay scoped to one investigation", async () => {
  const samples = Array.from({ length: 12 }, (_, i) => ["time", String(i)]);
  const lookup = async (name, query, opts) => {
    assert.equal(query.length, 120);
    assert.equal(opts.window, "2h");
    return JSON.stringify({
      type: "matrix",
      rows: [{ labels: { source: name }, samples }],
    });
  };
  const run = investigationTools(lookup, (data, code) => {
    assert.equal(code, "return 1");
    assert.equal(data.r1[0].samples.length, 12);
    assert.equal(data.r2[0].labels.source, "logql");
    return "1";
  });
  for (const name of ["promql", "logql"]) {
    const preview = JSON.parse(
      await run(name, { query: "x".repeat(120), window: "2h" }),
    );
    assert.equal(preview.previewOnly, true);
    assert.equal(preview.rows[0].samples.length, 5);
    assert.equal(preview.rows[0].sampleCount, 12);
  }
  assert.equal(await run("analyze", { code: "return 1" }), "1");
  assert.match(
    await investigationTools(lookup)("analyze", { code: "return 1" }),
    /No datasets/,
  );
});

test("analysis uses a bounded one-request socket", async (t) => {
  const { dir } = setup(t);
  const path = join(dir, "analysis.sock");
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let body = "";
    socket.on("data", (chunk) => (body += chunk));
    socket.on("end", () => {
      const { code, data } = JSON.parse(body);
      assert.equal(code, "return data.r1");
      socket.end(JSON.stringify({ value: data.r1 }));
    });
  });
  await new Promise((resolve) => server.listen(path, resolve));
  t.after(() => server.close());
  assert.deepEqual(
    JSON.parse(await analyze({ r1: [1, 2] }, "return data.r1", path)),
    { value: [1, 2] },
  );
  assert.throws(() => analyze({}, "x".repeat(6001), path), /too large/);
});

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
      async () => true,
      "America/Denver",
    );
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, sent, now, job, open };
}
test("watch deadlines and evidence follow the Denver clock across DST", async (t) => {
  const { open, job, sent } = setup(t);
  const q = open();
  const now = Date.parse("2026-03-08T08:30:00Z");
  assert.equal(q.localTime(now), "2026-03-08 01:30:00 MST");
  q.admit({ ...job, ts: now, kind: "watch", question: "1h Check AP" }, now);
  await q.tick(now);
  assert.match(sent[0].answer, /2026-03-08 03:30:00 MDT/);
  assert.equal(
    q.localTime(Date.parse("2026-07-01T05:30:00Z")),
    "2026-06-30 23:30:00 MDT",
  );
  assert.equal(
    q.localTime(Date.parse("2026-12-01T07:05:00Z")),
    "2026-12-01 00:05:00 MST",
  );
  q.db.close();
});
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
  assert.doesNotMatch(sent[0].answer, /workstation/i);
  q.db.close();
});

test("model readiness requires a healthy response on the forwarded socket", async (t) => {
  const { dir } = setup(t);
  const socket = join(dir, "health.sock");
  assert.equal(await modelReady(socket), false);
  const responses = [
    [200, '{"status":"ok"}'],
    [503, '{"status":"ok"}'],
    [200, '{"status":"loading"}'],
    [200, "invalid"],
    [302, ""],
    [200, null],
  ];
  const server = createHttpServer((req, res) => {
    assert.equal(req.url, "/health");
    assert.equal(req.method, "GET");
    const [status, body] = responses.shift();
    if (status === 302) res.setHeader("Location", "/unexpected");
    res.writeHead(status);
    if (body === null) res.flushHeaders();
    else res.end(body);
  });
  await new Promise((resolve) => server.listen(socket, resolve));
  t.after(() => server.close());
  assert.equal(await modelReady(socket), true);
  for (let i = 0; i < 4; i++) assert.equal(await modelReady(socket), false);
  assert.equal(await modelReady(socket, 100), false);
  assert.equal(responses.length, 0);
});

test("final inference failure explains an outage and retains links through delivery retries", async (t) => {
  const { open, job, now, sent } = setup(t);
  const q = open();
  let probes = 0;
  q.modelReady = async () => {
    probes++;
    return false;
  };
  q.infer = async () => {
    throw Error("internal detail");
  };
  q.backend = async (path) => {
    if (path === "/reply") throw Error("delivery failed");
    return JSON.stringify({
      hits: [
        {
          Title: "Public result",
          URL: "https://example.org/",
          Excerpt: "Test",
        },
      ],
    });
  };
  q.admit({ ...job, question: "Search the web for NixOS" }, now);
  await q.tick(now);
  assert.equal(probes, 0);
  await assert.rejects(q.tick(now + 15000), /delivery failed/);
  assert.equal(probes, 1);
  q.db.close();
  const restarted = open();
  await restarted.tick(now + 16000);
  assert.equal(sent.length, 1);
  assert.match(sent[0].answer, /workstation.*model is temporarily unavailable/);
  assert.match(sent[0].answer, /!status or !alerts/);
  assert.doesNotMatch(sent[0].answer, /internal detail/);
  assert.equal(sent[0].sources[0].Title, "Public result");
  restarted.db.close();
});

test("recovery, background failures and tool errors do not announce model outages", async (t) => {
  const { open, job, now, sent } = setup(t);
  const q = open();
  let probes = 0;
  q.modelReady = async () => {
    probes++;
    return false;
  };
  q.infer = async () => {
    throw Error("transient");
  };
  q.admit(job, now);
  await q.tick(now);
  q.infer = async () => "Recovered";
  await q.tick(now + 15000);
  assert.equal(sent[0].answer, "Recovered");
  q.infer = async () => {
    throw Error("failed");
  };
  q.admit({ ...job, kind: "digest", id: "digest:$test" }, now);
  await q.tick(now, true);
  await q.tick(now + 15000, true);
  assert.equal(sent.length, 1);
  q.backend = async (path, data) => {
    if (path === "/reply") return sent.push(data);
    throw Error("history unavailable");
  };
  q.admit({ ...job, kind: "changes", id: "$change" }, now);
  await q.tick(now);
  await q.tick(now + 15000);
  assert.doesNotMatch(sent[1].answer, /workstation/);
  assert.equal(probes, 0);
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
      up.on("error", () => s.destroy());
      s.on("error", () => up.destroy());
      s.pipe(up).pipe(s);
      s.on("close", () => up.destroy());
    });
    await new Promise((resolve) => server.listen(socketPath, resolve));
    t.after(() => server.close());
    assert.equal(await modelReady(socketPath), true);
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
  q.modelReady = async () => false;
  await q.tick(now);
  assert.deepEqual(q.typingRooms(now + 5000), ["alerts"]);
  await q.tick(now + 15000);
  assert.match(sent[0].answer, /workstation.*model is temporarily unavailable/);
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
  q.modelReady = async () => false;
  q.admit({ ...job, id: "$offline", question: request }, now + 3);
  await q.tick(now + 3);
  assert.match(
    replies[2].answer,
    /workstation.*model is temporarily unavailable/,
  );
  assert.equal(replies[2].sources[0].Title, "CVE-2024-12345");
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
