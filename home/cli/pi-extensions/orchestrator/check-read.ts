import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Match the path spellings Pi accepts, without reading any file from a brief.
export function filePath(cwd: string, path: string): string {
	let value = path.replace(/^@/, "").replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ");
	if (value === "~" || value.startsWith("~/")) value = homedir() + value.slice(1);
	if (value.startsWith("file://")) {
		try { value = fileURLToPath(value); } catch { /* Invalid paths cannot produce successful reads. */ }
	}
	return resolve(cwd, value);
}

type Range = { start: number; end: number };
type ReadDetails = {
	truncation?: { truncated?: boolean; outputLines?: number; firstLineExceedsLimit?: boolean; lastLinePartial?: boolean };
	imageUnsupportedByModel?: unknown;
};
const limited = /\n\n\[(\d+) more lines in file\. Use offset=(\d+) to continue\.\]$/;
const capped = /\n\n\[Showing lines (\d+)-(\d+) of (\d+)(?: \([^)]+ limit\))?\. Use offset=(\d+) to continue\.\]$/;

function positive(n: unknown): n is number {
	return typeof n === "number" && Number.isSafeInteger(n) && n > 0;
}

/** Coverage belongs to a single observed file version. Store line numbers only,
 * never file contents. Parallel pages can finish in either order. */
export class ReadCoverage {
	private ranges: Range[] = [];
	private total?: number;

	add(args: Record<string, unknown>, output: string, truncated: boolean, details: unknown): boolean {
		const start = args.offset === undefined ? 1 : args.offset;
		const limit = args.limit;
		if (!positive(start) || (limit !== undefined && !positive(limit))) return false;
		const info = details as ReadDetails | undefined;
		const cut = info?.truncation;
		if (info?.imageUnsupportedByModel || cut?.firstLineExceedsLimit || cut?.lastLinePartial || /^\[Line \d+ is .+, exceeds .+ limit\./.test(output)) return false;

		// Pi applies the caller's limit BEFORE the byte/line cap. Its
		// truncation.totalLines describes the selection, not the file. Only
		// the continuation footer reports the full length for these pages.
		const cap = capped.exec(output);
		const more = limited.exec(output);
		const body = output.slice(0, cap?.index ?? more?.index ?? output.length);
		const count = body.split("\n").length; // Pi counts a final empty line.
		const end = start + count - 1;
		if (!positive(end) || (limit !== undefined && count > limit)) return false;
		let total: number | undefined;
		if (cap) {
			if (Number(cap[1]) !== start || Number(cap[2]) !== end || Number(cap[4]) !== end + 1) return false;
			if (cut?.outputLines !== undefined && cut.outputLines !== count) return false;
			total = Number(cap[3]);
			if (total <= end) return false;
		} else if (truncated || (cut && cut.truncated !== false)) {
			// A result transformer may have dropped the footer. Complete head
			// lines are still usable, but only a later page can establish EOF.
			if (cut?.truncated !== true || cut.outputLines !== count || more || (this.total !== undefined && end >= this.total)) return false;
		} else if (!more && /\bUse offset=\d+ to continue\.\]\s*$/.test(output)) {
			return false;
		} else if (more) {
			if (limit !== count || Number(more[2]) !== end + 1 || !positive(Number(more[1]))) return false;
			total = end + Number(more[1]);
		} else if (limit === undefined || count < limit) {
			// A full-sized limited response alone is not proof of EOF.
			if (start === 1) return true;
			total = end;
		}
		if (total !== undefined && !positive(total)) return false;
		if ((this.total !== undefined && (end > this.total || total !== undefined && total !== this.total)) ||
			(total !== undefined && this.ranges.some(r => r.end > total))) {
			// Conflicting file lengths: never join pages across versions.
			this.ranges = [];
			this.total = undefined;
		}
		this.total ??= total;
		this.ranges.push({ start, end });
		this.ranges.sort((a, b) => a.start - b.start);
		const merged: Range[] = [];
		for (const range of this.ranges) {
			const prev = merged.at(-1);
			if (prev && prev.end + 1 >= range.start) prev.end = Math.max(prev.end, range.end);
			else merged.push(range);
		}
		this.ranges = merged;
		return merged.length === 1 && merged[0]!.start === 1 && merged[0]!.end === this.total;
	}
}
