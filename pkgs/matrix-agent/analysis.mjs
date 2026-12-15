import { connect } from "node:net";
import { obj, opt, str } from "@earendil-works/pi-schema";

const range = obj({
  query: str(),
  window: opt(str()),
  offset: opt(str()),
  step: opt(str()),
});
const timing =
  " Optional window (e.g. 30m, 6h), offset (end this long ago, up to 30d), step (e.g. 1m, default auto). Returns local ISO timestamps and string values.";
export const investigations = {
  grafana: {
    parameters: obj({ query: str() }),
    description:
      "Read provisioned Grafana dashboards. Empty query lists dashboards. Search panel title or metric, or use dashboard UID or UID/panelID. Queries use default variables and 5m intervals. Run them with promql or logql for values.",
  },
  promql: {
    parameters: range,
    description:
      "Evaluate PromQL on Maui's Prometheus. Instant by default. Set window for a range up to 7d. Up to 64 series." +
      timing,
  },
  logql: {
    parameters: range,
    description:
      'Query fleet Loki on Tala with LogQL. Stream samples (latest 25 redacted lines) or metrics e.g. sum by (device) (count_over_time({device="maui"}[5m])). Default 1h, max 24h.' +
      timing,
  },
  analyze: {
    parameters: obj({ code: str() }),
    description:
      "Run a JavaScript function body over full datasets from this turn only. Return a small JSON result. Example: return data.r1.map(row=>[row.labels.device,Math.max(...row.samples.map(([time,v])=>Number(v)))]); No I/O.",
  },
};

// The interpreter runs as a separate socket-activated user, once per request.
export function analyze(
  data,
  code,
  socketPath = process.env.ANALYSIS_SOCKET || "/run/matrix-analysis.sock",
) {
  const body = JSON.stringify({ data, code });
  if (Buffer.byteLength(body) > 1024 * 1024 || Buffer.byteLength(code) > 6000)
    throw Error("Analysis input too large");
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let reply = "";
    socket.setEncoding("utf8");
    socket.setTimeout(5000, () => socket.destroy(Error("Analysis timed out")));
    socket.on("error", () => reject(Error("Analysis unavailable")));
    socket.on("data", (chunk) => {
      reply += chunk;
      if (reply.length > 8192) socket.destroy(Error("Oversize result"));
    });
    socket.on("end", () => {
      try {
        const result = JSON.parse(reply);
        resolve(JSON.stringify(result));
      } catch {
        reject(Error("Invalid analysis result"));
      }
    });
    socket.end(body);
  });
}

// Only compact previews enter Pi's durable transcript. The full sanitized
// result set lives in this closure until the current investigation ends.
export function investigationTools(lookup, evaluate = analyze) {
  const data = {};
  return async (name, { query, code, window, offset, step }) => {
    if (name === "analyze") {
      if (!Object.keys(data).length)
        return "No datasets yet. Query grafana, promql or logql in this turn first.";
      return evaluate(data, code);
    }
    const raw = await lookup(name, query, { window, offset, step });
    if (Buffer.byteLength(raw) > 81920) throw Error("Dataset too large");
    const result = JSON.parse(raw);
    if (result.error) return String(result.error).slice(0, 240);
    const { rows, ...metadata } = result;
    const id = "r" + (Object.keys(data).length + 1);
    data[id] = rows;
    const preview = [];
    let omitted = false;
    for (const row of rows) {
      const n = row.samples?.length || 0;
      const item =
        n > 5
          ? {
              ...row,
              sampleCount: n,
              samples: [...row.samples.slice(0, 2), ...row.samples.slice(-3)],
            }
          : row;
      if (JSON.stringify([...preview, item]).length > 3400) {
        omitted = true;
        break;
      }
      if (n > 5) omitted = true;
      preview.push(item);
    }
    return JSON.stringify({
      ...metadata,
      dataset: "data." + id,
      rowCount: rows.length,
      previewOnly: omitted,
      rows: preview,
    });
  };
}
