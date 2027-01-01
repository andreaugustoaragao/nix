import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHARED_CORE_FILES = [
	"protocol.ts",
	"evidence.ts",
	"policy.ts",
	"check-read.ts",
	"check-deployment.ts",
] as const;

interface ChatCompletionRequest {
	model?: string;
	tools?: Array<{
		function?: {
			name?: string;
			parameters?: {
				properties?: {
					verification?: {
						items?: unknown;
					};
				};
			};
		};
	}>;
}

async function prepareExtension(root: string): Promise<string> {
	const configured = process.env.OMP_ORCHESTRATOR_EXT;
	if (configured) return configured;

	const extDir = join(root, "ext");
	const piCoreDir = resolve(HERE, "../../pi-extensions/orchestrator");
	await cp(HERE, extDir, { recursive: true });
	await chmod(extDir, 0o755);
	for (const file of ["orchestrator.test.ts", "transport.test.ts"]) {
		await rm(join(extDir, file), { force: true });
	}
	for (const file of SHARED_CORE_FILES) {
		await cp(join(piCoreDir, file), join(extDir, file));
		await chmod(join(extDir, file), 0o644);
	}
	const protoPath = join(extDir, "protocol.ts");
	const proto = await readFile(protoPath, "utf8");
	await writeFile(
		protoPath,
		proto.replace(
			'import type { ToolAnnotations } from "@earendil-works/pi-coding-agent";',
			"export interface ToolAnnotations { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean; }",
		),
	);
	for (const file of ["index.ts", "ui.ts"]) {
		const target = join(extDir, file);
		const text = await readFile(target, "utf8");
		await writeFile(target, text.replaceAll("../../pi-extensions/orchestrator/", "./"));
	}
	return join(extDir, "index.ts");
}
function readJsonBody(req: IncomingMessage): Promise<ChatCompletionRequest> {
	const { promise, resolve: resolveBody, reject } = Promise.withResolvers<ChatCompletionRequest>();
	const chunks: Buffer[] = [];
	req.on("data", (chunk: Buffer) => chunks.push(chunk));
	req.on("end", () => {
		try {
			resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8")) as ChatCompletionRequest);
		} catch (err) {
			reject(err);
		}
	});
	req.on("error", reject);
	return promise;
}

function writeSseReply(res: ServerResponse, id: string, model: string, delta: Record<string, unknown>, finishReason: string) {
	const base = { id, object: "chat.completion.chunk", created: 0, model };
	const chunks = [
		{ ...base, choices: [{ index: 0, delta, finish_reason: null }] },
		{ ...base, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] },
		{ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } },
	];
	res.writeHead(200, { "content-type": "text/event-stream" });
	res.end(`${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`);
}

function runOmp(
	ompBin: string,
	args: string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
	const { promise, resolve: resolveRun, reject } = Promise.withResolvers<{
		stdout: string;
		stderr: string;
		code: number | null;
	}>();
	const child = spawn(ompBin, args, {
		cwd,
		env,
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 25_000,
		killSignal: "SIGKILL",
	});
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", (d: string) => {
		stdout += d;
	});
	child.stderr.on("data", (d: string) => {
		stderr += d;
	});
	child.on("error", reject);
	child.on("close", (code) => {
		resolveRun({ stdout, stderr, code });
	});
	return promise;
}

async function runLoopbackScenario(
	mode: "happy" | "executor-400",
): Promise<{ seen: string[]; stdout: string; stderr: string; code: number | null }> {
	const root = await mkdtemp(join(tmpdir(), `omp-orch-transport-${mode}-`));
	const home = join(root, "home");
	const agent = join(home, ".omp", "agent");
	const cwd = join(root, "checkout");
	await mkdir(agent, { recursive: true });
	await mkdir(cwd, { recursive: true });

	const seen: string[] = [];
	const server = createServer(async (req, res) => {
		try {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			if (!url.pathname.endsWith("/chat/completions")) {
				res.writeHead(404);
				res.end("not found");
				return;
			}
			const body = await readJsonBody(req);
			const model = String(body.model ?? "");
			seen.push(model);

			const handoff = body.tools?.find((t) => t.function?.name === "orchestrator_handoff");
			assert.ok(handoff, "expected orchestrator_handoff tool schema on wire");
			const items = handoff.function?.parameters?.properties?.verification?.items;
			assert.ok(items && typeof items === "object" && !Array.isArray(items), "verification.items must be an object schema");
			const anyOf = (items as { anyOf?: unknown }).anyOf;
			assert.ok(Array.isArray(anyOf) && anyOf.length === 4, "verification.items.anyOf must declare 4 arms");
			assert.ok(
				anyOf.every((arm) => arm && typeof arm === "object" && !Array.isArray(arm) && Object.keys(arm as object).length > 0),
				"verification.items.anyOf arms must be non-empty objects",
			);

			if (mode === "executor-400" && seen.length === 2) {
				res.writeHead(400, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: "synthetic request rejected", type: "invalid_request_error" } }));
				return;
			}

			const action = seen.length === 1 ? "execute" : seen.length === 2 ? "review" : null;
			const payload =
				action === "execute"
					? {
							action,
							summary: "Verify a harmless observation",
							steps: ["Use the review handoff"],
							verification: [{ kind: "bash", command: "git diff --check" }],
						}
					: { action, summary: "No files touched", checksRun: ["none (smoke)"] };
			const delta = action
				? {
						role: "assistant",
						tool_calls: [
							{
								index: 0,
								id: `call_${action}`,
								type: "function",
								function: { name: "orchestrator_handoff", arguments: JSON.stringify(payload) },
							},
						],
					}
				: { role: "assistant", content: "SMOKE_REVIEW_FINISHED" };

			writeSseReply(res, `chatcmpl-${seen.length}`, model, delta, action ? "tool_calls" : "stop");
		} catch (err) {
			res.writeHead(500, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: String(err) } }));
		}
	});
	const listened = Promise.withResolvers<void>();
	server.once("error", listened.reject);
	server.listen(0, "127.0.0.1", () => listened.resolve());
	await listened.promise;

	try {
		const addr = server.address();
		assert.ok(addr && typeof addr === "object");
		await writeFile(
			join(agent, "models.yml"),
			[
				"providers:",
				"  fake:",
				`    baseUrl: http://127.0.0.1:${addr.port}/v1`,
				"    auth: none",
				"    api: openai-completions",
				"    models:",
				"      - id: planner",
				"        name: Planner",
				"        reasoning: false",
				"      - id: executor",
				"        name: Executor",
				"        reasoning: false",
				"",
			].join("\n"),
		);

		const extEntry = await prepareExtension(root);
		const ompBin = process.env.OMP_BIN || "omp";
		const { stdout, stderr, code } = await runOmp(
			ompBin,
			[
				"--print",
				"--mode=json",
				"--no-session",
				"--no-extensions",
				"--no-skills",
				"--no-rules",
				"--no-lsp",
				"--offline",
				"--no-judge",
				"--no-spotlight",
				"--no-prewalk",
				"--no-title",
				"--model=fake/planner",
				"--plan=fake/planner",
				"--smol=fake/executor",
				"--thinking=off",
				"-e",
				extEntry,
				"Orchestrator loopback smoke",
			],
			cwd,
			{
				PATH: process.env.PATH,
				HOME: home,
				PI_CODING_AGENT_DIR: agent,
				XDG_CONFIG_HOME: join(home, "config"),
				XDG_CACHE_HOME: join(home, "cache"),
				XDG_STATE_HOME: join(home, "state"),
				OMP_ORCHESTRATOR_ENABLED: "1",
				OMP_ORCHESTRATOR_PLANNER: "fake/planner",
				OMP_ORCHESTRATOR_EXECUTOR: "fake/executor",
			},
		);
		return { seen, stdout, stderr, code };
	} finally {
		const closed = Promise.withResolvers<void>();
		server.close(() => closed.resolve());
		await closed.promise;
		await rm(root, { recursive: true, force: true });
	}
}

test("OMP Orchestrator sends compatible wire schema and completes planner -> executor -> planner review", async () => {
	const { seen, stdout, stderr, code } = await runLoopbackScenario("happy");
	const summary = stdout
		.split("\n")
		.filter(Boolean)
		.map((l) => {
			try {
				const e = JSON.parse(l) as { type?: string; message?: { role?: string; model?: string; content?: Array<{ type?: string; text?: string; name?: string }> }; customType?: string };
				if (e.type === "message_end" && e.message) {
					const txt = (e.message.content ?? []).map((c) => c.name ?? (c.text ?? "").slice(0, 80)).join("|");
					return `${e.message.role}:${e.message.model ?? ""}:${txt}`;
				}
				return e.type === "custom_message" ? `custom:${e.customType}` : "";
			} catch {
				return "";
			}
		})
		.filter(Boolean)
		.join("\n");
	assert.deepEqual(seen, ["planner", "executor", "planner"], `exit=${code} stderr=${stderr.slice(0, 400)}\n${summary}`);
	assert.match(stdout, /SMOKE_REVIEW_FINISHED/);
	assert.doesNotMatch(stdout, /Executor ended without calling/);
});

test("OMP Orchestrator stops on terminal HTTP 400 without triggering fallback review", async () => {
	const { seen, stdout, stderr, code } = await runLoopbackScenario("executor-400");
	assert.deepEqual(seen, ["planner", "executor"], `exit=${code} stderr=${stderr.slice(0, 600)}`);
	assert.match(stdout + stderr, /Executor model request failed: fake\/executor \(HTTP 400\)/);
	assert.doesNotMatch(stdout, /Executor ended without calling/);
});
