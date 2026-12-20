/**
 * Pure, zero-spawn helpers for emitting OSC 7501 (Program Status Protocol rev 0.4)
 * child/root records and opt-in OSC 26 (Terminal Agent Protocol v1) metadata.
 */

export type Osc7501State = "idle" | "working" | "done" | "blocked" | "error" | "clear";
export type Osc7501BlockedKind = "permission" | "question" | "auth";

export interface Osc7501Report {
	state: Osc7501State;
	id?: string;
	kind?: Osc7501BlockedKind;
	progress?: number;
	app?: string;
	title?: string;
	msg?: string;
}

export type Osc26Status =
	| "idle"
	| "running"
	| "awaiting-approval"
	| "awaiting-input"
	| "error"
	| "finished";

export interface Osc26Payload {
	codeAgent?: string;
	sessionId?: string;
	sessionTitle?: string;
	projectFolder?: string;
	workTree?: string;
	mode?: string;
	status?: Osc26Status | "";
	detail?: string;
	taskProgress?: string;
	taskList?: string[];
}

const APP_PATTERN = /^[A-Za-z0-9_.+-]{1,32}$/;
const ID_PATTERN = /^[A-Za-z0-9_.+-]{1,32}(?:\/[A-Za-z0-9_.+-]{1,32}){0,7}$/;
const CONTROL_AND_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
const CONTROL_PRESERVE_NL_RE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

function sanitizeSingleLine(text: string): string {
	return text.replace(CONTROL_AND_BIDI_RE, " ").replace(/\s+/g, " ").trim();
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	let end = text.length;
	while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > maxBytes) {
		end--;
	}
	return text.slice(0, end);
}

function encodeBase64Utf8(text: string, maxBytes: number, preserveNewlines = false): string {
	const cleaned = preserveNewlines
		? text.replace(CONTROL_PRESERVE_NL_RE, " ").trim()
		: sanitizeSingleLine(text);
	if (!cleaned) return "";
	return Buffer.from(truncateUtf8Bytes(cleaned, maxBytes), "utf8").toString("base64");
}

export function canEmitOsc7501(
	env: Record<string, string | undefined> = process.env,
	isTTY: boolean = Boolean(process.stdout.isTTY),
): boolean {
	if (!isTTY) return false;
	const override = env.PI_PROGRAM_STATUS;
	if (override === "0") return false;
	if (override === "1") return true;
	return Boolean(
		env.HC_TERMINAL_ID?.trim() ||
			env.REX_BLOCK?.trim() ||
			env.TERM_PROGRAM?.trim().toLowerCase() === "rex",
	);
}

export function formatOsc7501(report: Osc7501Report): string {
	const pairs: string[] = [`state=${report.state}`];
	if (report.id && report.id.length <= 128 && ID_PATTERN.test(report.id)) {
		pairs.push(`id=${report.id}`);
	}
	if (report.state === "blocked" && report.kind) {
		pairs.push(`kind=${report.kind}`);
	}
	if (
		(report.state === "working" || report.state === "blocked") &&
		typeof report.progress === "number" &&
		Number.isFinite(report.progress)
	) {
		const pct = Math.max(0, Math.min(100, Math.round(report.progress)));
		pairs.push(`progress=${pct}`);
	}
	if (report.app && APP_PATTERN.test(report.app)) {
		pairs.push(`app=${report.app}`);
	}
	if (report.title) {
		const encoded = encodeBase64Utf8(report.title, 192);
		if (encoded) pairs.push(`title=${encoded}`);
	}
	if (report.msg) {
		const encoded = encodeBase64Utf8(report.msg, 2048);
		if (encoded) pairs.push(`msg=${encoded}`);
	}
	return `\x1b]7501;${pairs.join(":")}\x1b\\`;
}

export function emitOsc7501(
	report: Osc7501Report,
	writer: (seq: string) => void = (seq) => process.stdout.write(seq),
): boolean {
	if (!canEmitOsc7501()) return false;
	writer(formatOsc7501(report));
	return true;
}

export function canEmitOsc26(): boolean {
	return Boolean(process.stdout.isTTY) && process.env.PI_OSC26 === "1";
}

export function formatOsc26(payload: Osc26Payload): string {
	const agent = payload.codeAgent && /^[A-Za-z0-9_.-]+$/.test(payload.codeAgent)
		? payload.codeAgent
		: "pi";
	const pairs: string[] = [`CodeAgent=${agent}`];

	const pushB64 = (key: string, val: string | undefined, maxBytes = 512, preserveNl = false) => {
		if (val === undefined) return;
		if (val === "") {
			pairs.push(`${key}=`);
			return;
		}
		const encoded = encodeBase64Utf8(val, maxBytes, preserveNl);
		pairs.push(`${key}=${encoded}`);
	};

	pushB64("SessionId", payload.sessionId, 128);
	pushB64("SessionTitle", payload.sessionTitle, 192);
	pushB64("ProjectFolder", payload.projectFolder, 512);
	pushB64("WorkTree", payload.workTree, 512);
	pushB64("Mode", payload.mode, 128);

	if (payload.status !== undefined) {
		pairs.push(`Status=${payload.status}`);
	}
	pushB64("Detail", payload.detail, 256);

	if (payload.taskProgress !== undefined) {
		if (payload.taskProgress === "" || /^\d+\/\d+$/.test(payload.taskProgress)) {
			pairs.push(`TaskProgress=${payload.taskProgress}`);
		}
	}
	if (payload.taskList !== undefined) {
		const joined = payload.taskList.map((item) => sanitizeSingleLine(item)).filter(Boolean).join("\n");
		pairs.push(`TaskList=${joined ? encodeBase64Utf8(joined, 1536, true) : ""}`);
	}

	return `\x1b]26;${pairs.join(";")}\x1b\\`;
}

export function emitOsc26(
	payload: Osc26Payload,
	writer: (seq: string) => void = (seq) => process.stdout.write(seq),
): boolean {
	if (!canEmitOsc26()) return false;
	writer(formatOsc26(payload));
	return true;
}
