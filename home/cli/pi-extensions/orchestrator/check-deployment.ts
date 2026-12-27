import { basename } from "node:path";
import { isReadOnlySegment, parseAndOnlyShell, parseReadOnlyShell } from "./protocol.ts";

type Deployment = "binary" | "activation";
const installPath = /\/(?:s?bin|\.local\/share\/[^/]+\/build)(?:\/|$)/;
const installers = new Set(["cp", "mv", "install", "ln", "rsync"]);
const actions = new Map<string, string[]>([
	["nixos-rebuild", ["switch"]], ["darwin-rebuild", ["switch"]], ["home-manager", ["switch"]],
	["switch-to-configuration", ["switch"]], ["darwin-nix-rebuild", ["start"]],
	["systemctl", ["restart", "reload", "start", "enable", "daemon-reload", "reload-or-restart", "try-restart"]],
	["service", ["restart", "reload", "start"]], ["docker-compose", ["up"]], ["helm", ["upgrade"]], ["kubectl", ["apply"]],
]);

function direct(words: readonly string[]): Deployment | undefined {
	const bin = basename(words[0] ?? "");
	const args = words.slice(1);
	if (installers.has(bin) && args.some(a => installPath.test(a))) return "binary";
	if (actions.get(bin)?.some(action => args.includes(action))) return "activation";
	if (bin === "docker" && args.includes("compose") && args.includes("up")) return "activation";
}

// Unparseable shell syntax and opaque command runners are not proof of safety.
// Prefer over-guarding a possible deployment to silently bypassing its gate.
function possible(text: string): Deployment | undefined {
	const words = text.split(/[\s'"`;&|()<>]+/);
	if (words.some(w => installers.has(basename(w))) && installPath.test(text)) return "binary";
	for (const word of words) {
		const bin = basename(word);
		if (actions.get(bin)?.some(verb => words.includes(verb))) return "activation";
		if (bin === "docker" && words.includes("compose") && words.includes("up")) return "activation";
	}
}

function segment(words: readonly string[], depth: number, strict: boolean): Deployment | undefined {
	let i = 0;
	while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i] ?? "")) i++;
	const cmd = words.slice(i);
	const bin = basename(cmd[0] ?? "");
	const kind = direct(cmd);
	if (kind) return strict && cmd.some(w => /^(--help|--version|--dry-run|-h)$/.test(w)) ? undefined : kind;
	// Arguments to observers are data, not executable text. Check the actual
	// argv first (including elevate's argv, which is not a shell string).
	if (!bin || isReadOnlySegment(cmd)) return;
	if (depth < 4) {
		if (/^(?:ba|da|z|k)?sh$/.test(bin)) {
			const flag = cmd.findIndex(w => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w));
			if (flag > 0 && cmd[flag + 1]) {
				const nested = shell(cmd[flag + 1]!, depth + 1, strict);
				if (nested || strict || cmd.length === flag + 2) return nested;
			}
		}
		if (["sudo", "doas", "command", "exec", "env", "pi-rs", "time", "nohup", "!"].includes(bin)) {
			let j = 1;
			while (cmd[j]?.startsWith("-")) {
				const flag = cmd[j++]!;
				if (flag === "--") break;
				if (["-u", "-g", "-h", "--user", "--group", "--host"].includes(flag)) j++;
			}
			if (j < cmd.length) return segment(cmd.slice(j), depth + 1, strict);
		}
	}
	if (!strict) return possible(cmd.join(" "));
}

function shell(command: string, depth: number, strict: boolean): Deployment | undefined {
	const parts = strict ? parseAndOnlyShell(command) : parseReadOnlyShell(command);
	if (!parts) return strict ? undefined : possible(command);
	const kinds = parts.map(part => segment(part, depth, strict));
	return kinds.includes("binary") ? "binary" : kinds.includes("activation") ? "activation" : undefined;
}

// Guard ambiguous invocations too, but a failed deployment can only be
// recovered by a recognized retry whose exit status is attributable to it.
export function deployment(name: string, args: Record<string, unknown>, strict = false): Deployment | undefined {
	if (name === "bash" && typeof args.command === "string") return shell(args.command, 0, strict);
	if (name === "elevate" && Array.isArray(args.argv) && args.argv.every(w => typeof w === "string")) return segment(args.argv, 0, strict);
	if ((name === "write" || name === "edit") && typeof args.path === "string" && installPath.test(args.path)) return "binary";
}
