import { createServer, request } from "node:http";
import { rmSync, chmodSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { Queue } from "./queue.mjs";
import { investigate, modelReady } from "./harness.mjs";

const socket = process.env.AGENT_SOCKET || "/run/matrix-agent/agent.sock";
const modelSocket = process.env.MODEL_SOCKET || "/run/matrix-model/model.sock";
const backend = (path, payload) =>
  new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: process.env.TOOLS_SOCKET || "/run/matrix-ops/tools.sock",
        method: "POST",
        path,
        signal: AbortSignal.timeout(20000),
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (body += chunk));
        res.on("error", reject);
        res.on("end", () =>
          res.statusCode < 300
            ? resolve(body)
            : reject(Error("backend unavailable")),
        );
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(payload));
  });
const queue = new Queue(
  process.env.STATE_DIRECTORY || "/var/lib/matrix-agent",
  backend,
  (options) => investigate({ ...options, socketPath: modelSocket }),
  () => modelReady(modelSocket),
);
const server = createServer(async (req, res) => {
  try {
    if (req.url === "/typing" && req.method === "GET") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(queue.typingRooms()));
      return;
    }
    if (req.url !== "/event" || req.method !== "POST") throw Error();
    let data = "";
    req.setEncoding("utf8");
    for await (const chunk of req) {
      data += chunk;
      if (data.length > 12000) throw Error();
    }
    queue.admit(JSON.parse(data));
    res.writeHead(202).end();
  } catch {
    res.writeHead(400).end();
  }
});
rmSync(socket, { force: true });
server.listen(socket, () => chmodSync(socket, 0o660));
async function run(background) {
  for (;;) {
    try {
      if (!(await queue.tick(Date.now(), background))) await sleep(300);
    } catch {
      console.error("Matrix AI queue unavailable, retrying");
      await sleep(5000);
    }
  }
}
await Promise.all([run(false), run(true)]);
