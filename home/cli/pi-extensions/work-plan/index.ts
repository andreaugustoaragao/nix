import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { clean, isComplete, panel, progress, stepsOf, type Action, type Plan, type Status } from "./panel.ts";

const KEY = "work-plan:v1";
const statuses = ["pending", "active", "done", "blocked"] as const;
const isStatus = (value: unknown): value is Status => statuses.some((s) => s === value);
const titleSchema = Type.String({ minLength: 1, maxLength: 160 });
const groupsSchema = Type.Array(Type.Object({
	name: Type.String({ minLength: 1, maxLength: 48 }),
	steps: Type.Array(Type.String({ minLength: 1, maxLength: 180 }), { minItems: 1, maxItems: 16 }),
}), { minItems: 1, maxItems: 8 });
const schema = Type.Object({
	action: StringEnum(["create", "update", "list"] as const),
	title: Type.Optional(titleSchema), groups: Type.Optional(groupsSchema),
	step: Type.Optional(Type.Integer({ minimum: 1, description: "1-based step number across all groups" })),
	status: Type.Optional(StringEnum(statuses)),
});
function label(text: string) { const s = clean(text); if (!s) throw new Error("Plan labels cannot be blank."); return s; }
function makePlan(title: string, groups: { name: string; steps: string[] }[]): Plan {
	return { title: label(title), groups: groups.map((g) => ({ name: label(g.name), steps: g.steps.map((text) => ({ text: label(text), status: "pending" })) })) };
}
function decode(x: unknown): Plan | undefined {
	if (!x || typeof x !== "object" || !("title" in x) || typeof x.title !== "string" || !("groups" in x) || !Array.isArray(x.groups)) return;
	if (x.groups.length < 1 || x.groups.length > 8) return;
	try {
		return { title: label(x.title.slice(0, 160)), groups: x.groups.map((g) => {
			if (!g || typeof g.name !== "string" || !Array.isArray(g.steps) || !g.steps.length || g.steps.length > 16) throw new Error();
			return { name: label(g.name.slice(0, 48)), steps: g.steps.map((s: { text: string; status: Status }) => {
				if (!s || typeof s.text !== "string" || !isStatus(s.status)) throw new Error();
				return { text: label(s.text.slice(0, 180)), status: s.status };
			}) };
		}) };
	} catch { return; }
}
function demoPlan() {
	const p = makePlan("Durable Agent Architectures for Contact Center — research → dashboard", [
		{ name: "Context", steps: ["Gather vault context: Infinity/Kestrel architecture + Pi Durable note", "Define research scope and questions"] },
		{ name: "Research", steps: ["Web sweep: durable agent frameworks & crash-safe orchestration", "Web sweep: agentic AI in contact centers (production evidence)", "Targeted follow-ups on gaps"] },
		{ name: "Synthesis", steps: ["Compare recovery guarantees across frameworks", "Map findings to contact-center requirements"] },
		{ name: "Deliverable", steps: ["Build the evidence dashboard", "Verify references and publish the summary"] },
	]);
	stepsOf(p)[0]!.status = "active";
	return p;
}

export default function (pi: ExtensionAPI) {
	let plan: Plan | undefined, demo: Plan | undefined, folded = false, offset: number | undefined;
	let redraw: (() => void) | undefined, tick: ReturnType<typeof setInterval> | undefined;
	let started: number | undefined, calls = 0, phase = "Working", mounted = false;
	let visibleStart = 0, maxScroll = 0;
	// Completed plans stay on the branch; showing one is a temporary view choice.
	let reviewingCompleted: Plan | undefined;
	const executing = new Set<string>();
	const display = () => demo ?? plan;
	const visiblePlan = () => {
		const current = display();
		return current && (!isComplete(current) || reviewingCompleted === current) ? current : undefined;
	};
	const stopClock = () => { if (tick) clearInterval(tick); tick = undefined; };
	const clock = () => {
		if (!mounted || started === undefined) return stopClock();
		if (!tick) { tick = setInterval(() => redraw?.(), 160); tick.unref(); }
	};
	function refresh(ctx: ExtensionContext) {
		if (ctx.mode !== "tui") return;
		if (!visiblePlan() && started === undefined) {
			if (mounted) { ctx.ui.setWidget(KEY, undefined); ctx.ui.setWidget(KEY + ":keys", undefined); mounted = false; redraw = undefined; }
		} else if (!mounted) {
			mounted = true;
			ctx.ui.setWidget(KEY, (tui, theme) => {
				redraw = () => tui.requestRender();
				return panel(tui, theme, () => ({ plan: visiblePlan(), demo: !!demo && started === undefined, folded, offset,
					running: started !== undefined, elapsed: started === undefined ? 0 : performance.now() - started, calls,
					phase: executing.size ? "Using tools" : phase }),
					(a) => { void control(a, ctx); }, (n) => { offset = n; redraw?.(); },
					() => { const s = pi.getSettings(); return s.terminal?.showImages !== false && !s.images?.blockImages; },
					(start, max) => { visibleStart = start; maxScroll = max; });
			}, { placement: "aboveEditor" });
			ctx.ui.setWidget(KEY + ":keys", (_tui, theme) => ({
				invalidate() {},
				render(width) {
					if (!visiblePlan()) return [];
					const keys = getKeybindings();
					const busy = started !== undefined;
					const text = (s: string) => theme.fg("muted", s);
					const key = (id: Parameters<typeof keys.getKeys>[0]) => keys.getKeys(id)[0] ?? "";
					const pill = (name: string, k: string) => k ? text(`${name} `) + theme.fg("accent", k) : "";
					const left = text("◇  ") + theme.bold("Main") + text(`  ·  ${pi.getThinkingLevel()}`);
					const right = (busy ? [pill("Queue", key("app.message.followUp")), pill("Steer", key("tui.input.submit")), pill("Stop", key("app.interrupt"))] : [pill("Send", key("tui.input.submit"))]).filter(Boolean).join("    ");
					if (width <= visibleWidth(right) + 3) return [truncateToWidth(right, width, "…")];
					const shown = truncateToWidth(left, width - visibleWidth(right) - 2, "…");
					return [shown + " ".repeat(width - visibleWidth(shown) - visibleWidth(right) - 1) + right];
				},
			}), { placement: "belowEditor" });
		}
		clock(); redraw?.();
	}
	function sync(ctx: ExtensionContext) {
		plan = demo = reviewingCompleted = undefined; folded = false; offset = undefined;
		const entries = ctx.sessionManager.getBranch();
		for (let i = entries.length - 1; i >= 0; i--) {
			const e = entries[i]!;
			if (e.type === "custom" && e.customType === KEY) { plan = decode(e.data); break; }
		}
		refresh(ctx);
	}
	function persist(ctx: ExtensionContext) {
		pi.appendEntry(KEY, plan ? structuredClone(plan) : null);
		offset = undefined; refresh(ctx);
	}
	async function control(a: Action, ctx: ExtensionContext) {
		if (a === "toggle") {
			const current = display();
			if (current && isComplete(current)) reviewingCompleted = undefined;
			else folded = !folded;
		}
		else if (a === "exit") { demo = undefined; offset = undefined; folded = false; }
		else if (a === "next" && demo) {
			const steps = stepsOf(demo), i = steps.findIndex((s) => s.status === "active");
			if (i < 0) demo = demoPlan();
			else { steps[i]!.status = "done"; if (steps[i + 1]) steps[i + 1]!.status = "active"; }
			if (isComplete(demo)) demo = undefined; // End the preview; restore the real plan, if any.
			offset = undefined;
		} else if (a === "clear" && plan && !demo) {
			const existing = plan;
			if (!await ctx.ui.confirm("Clear work plan?", "Remove the plan from this branch. This does not cancel the agent.") || plan !== existing) return;
			plan = reviewingCompleted = undefined; persist(ctx); return;
		}
		refresh(ctx);
	}
	pi.on("session_start", (_, ctx) => {
		// Only replace the working loader. Retry and compaction remain Pi-owned.
		if (ctx.mode === "tui") ctx.ui.setWorkingVisible(false);
		sync(ctx);
	});
	pi.on("session_tree", (_, ctx) => sync(ctx));
	pi.on("session_shutdown", (_, ctx) => {
		stopClock(); started = undefined; executing.clear();
		if (ctx.mode === "tui" && mounted) { ctx.ui.setWidget(KEY, undefined); ctx.ui.setWidget(KEY + ":keys", undefined); }
		if (ctx.mode === "tui") ctx.ui.setWorkingVisible(true);
		mounted = false; redraw = undefined;
	});
	pi.on("agent_start", (_, ctx) => {
		if (ctx.mode !== "tui") return;
		demo = undefined; started ??= performance.now(); phase = "Working"; refresh(ctx);
	});
	pi.on("message_update", ({ assistantMessageEvent: e }) => {
		if (e.type === "thinking_start") phase = "Thinking";
		else if (e.type === "thinking_end" || e.type === "text_start") phase = "Working";
	});
	pi.on("tool_execution_start", (e) => {
		if (started === undefined || e.toolName === "work_plan") return;
		executing.add(e.toolCallId); calls++;
	});
	pi.on("tool_execution_end", (e) => { executing.delete(e.toolCallId); });
	// End each working interval before Pi starts a retry or compaction indicator.
	pi.on("agent_end", (_, ctx) => { started = undefined; calls = 0; executing.clear(); refresh(ctx); });
	pi.registerTool<typeof schema, { summary: string }>({
		name: "work_plan", label: "Work plan", parameters: schema, executionMode: "sequential",
		description: "Maintain a visible, grouped checklist for multi-stage tasks. create(title, groups:[{name, steps:string[]}]) replaces the plan; update(step,status) sets one step by its 1-based number; list returns the current plan. Creating a plan does not execute it.",
		promptSnippet: "Show and update a grouped work plan for substantial multi-stage work",
		promptGuidelines: ["Use work_plan for multi-stage tasks with distinct deliverables, or when the user asks to see a plan. Skip it for simple questions. Mark steps active when starting, done only after completing them, and blocked when appropriate."],
		async execute(_id, args, signal, _onUpdate, ctx) {
			signal?.throwIfAborted();
			if (args.action === "create") {
				if (!args.title || !args.groups?.length) throw new Error("create requires a title and groups of steps");
				plan = makePlan(args.title, args.groups); folded = false; demo = reviewingCompleted = undefined; persist(ctx);
			} else if (args.action === "update") {
				if (!plan || !args.step || !isStatus(args.status)) throw new Error("update requires a current plan, step number and status");
				const next = structuredClone(plan), step = stepsOf(next)[args.step - 1];
				if (!step) throw new Error(`No step ${args.step} in the current plan`);
				const wasComplete = isComplete(plan);
				step.status = args.status;
				if (wasComplete && !isComplete(next)) folded = false;
				reviewingCompleted = wasComplete && reviewingCompleted === plan && isComplete(next) ? next : undefined;
				plan = next; demo = undefined; persist(ctx);
			}
			let i = 0;
			const summary = plan ? `${progress(stepsOf(plan))} · ${plan.title}` : "No work plan";
			const text = plan && args.action !== "update" ? summary + "\n" + plan.groups.map((g) => g.name + ":\n" + g.steps.map((s) => `${++i}. [${s.status}] ${s.text}`).join("\n")).join("\n") : summary;
			return { content: [{ type: "text", text }], details: { summary } };
		},
		renderShell: "self",
		renderCall: () => ({ render: () => [], invalidate() {} }),
		renderResult(result, options, theme, ctx) {
			const text = result.content.find((item) => item.type === "text")?.text ?? "";
			// The dock already shows the update. Keep its receipt in the transcript
			// for Ctrl+O, instead of repeating the same heading after each step.
			if (mounted && !options.expanded && !ctx.isError) return { render: () => [], invalidate() {} };
			return new Text(theme.fg(ctx.isError ? "error" : "muted", options.expanded || ctx.isError ? text : `Plan · ${result.details?.summary ?? "updated"}`), ctx.outputPad, 0);
		},
	});
	pi.registerCommand("work-plan", {
		description: "Work plan: demo, next, exit, show, hide, up, down, follow, clear",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") return;
			const cmd = args.trim().toLowerCase();
			if (cmd === "demo") { demo = demoPlan(); folded = false; offset = undefined; }
			else if (cmd === "exit" || cmd === "next") { if (demo) await control(cmd, ctx); return; }
			else if (!display()) { ctx.ui.notify("No plan yet. Try /work-plan demo or ask Pi to plan a multi-stage task.", "info"); return; }
			else if (cmd === "clear") { if (demo) await control("exit", ctx); else await control(cmd, ctx); return; }
			else if (["up", "down", "follow", "show"].includes(cmd) || (!cmd && !visiblePlan())) {
				const current = display()!;
				reviewingCompleted = isComplete(current) ? current : undefined;
				folded = false;
				if (cmd === "follow") offset = undefined;
				if (cmd === "up" || cmd === "down") offset = Math.max(0, Math.min(maxScroll, visibleStart + (cmd === "up" ? -3 : 3)));
			}
			else if (cmd === "hide" || !cmd) { reviewingCompleted = undefined; folded = cmd === "hide" || !folded; }
			else { ctx.ui.notify("Use /work-plan demo|next|exit|show|hide|up|down|follow|clear", "info"); return; }
			refresh(ctx);
		},
	});
}
