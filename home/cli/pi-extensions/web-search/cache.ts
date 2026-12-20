import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import type { SearchProviderId, SearchResponse } from "./types";

const DEFAULT_TTL_MS = 30 * 60_000;
const DAY_RECENCY_TTL_MS = 5 * 60_000;
const MAX_MEMORY_CACHE_ENTRIES = 200;

interface CacheEntry {
	timestamp: number;
	response: SearchResponse;
}

export interface SearchCacheKeyInput {
	query: string;
	recency?: string;
	limit?: number;
	provider?: string;
}

export function isCacheEnabled(): boolean {
	const raw = (process.env.PI_WEB_SEARCH_CACHE ?? "").trim().toLowerCase();
	return raw !== "0" && raw !== "false" && raw !== "off";
}

export function resolveCacheDir(): string {
	const override = process.env.PI_WEB_SEARCH_CACHE_DIR?.trim();
	if (override) return override;
	return path.join(os.homedir(), ".pi", "agent", "webcache", "search");
}

export function getCacheTtlMs(recency?: string): number {
	return recency === "day" ? DAY_RECENCY_TTL_MS : DEFAULT_TTL_MS;
}

export function computeSearchCacheKey(input: SearchCacheKeyInput): string {
	const normQuery = input.query.trim().replace(/\s+/g, " ").toLowerCase();
	const normProvider = (input.provider ?? "auto").trim().toLowerCase() || "auto";
	const payload = `${normProvider}|${input.recency ?? ""}|${input.limit ?? ""}|${normQuery}`;
	return createHash("sha256").update(payload).digest("hex");
}

export class SearchCache {
	private readonly memory = new Map<string, CacheEntry>();

	clearMemory(): void {
		this.memory.clear();
	}

	async get(key: string, ttlMs: number): Promise<SearchResponse | null> {
		if (!isCacheEnabled()) return null;
		const now = Date.now();

		const mem = this.memory.get(key);
		if (mem) {
			if (now - mem.timestamp < ttlMs) {
				return mem.response;
			}
			this.memory.delete(key);
		}

		const filePath = path.join(resolveCacheDir(), `${key}.json`);
		try {
			const raw = await fs.readFile(filePath, "utf8");
			const parsed = JSON.parse(raw) as Partial<CacheEntry>;
			if (
				typeof parsed.timestamp === "number" &&
				now - parsed.timestamp < ttlMs &&
				parsed.response &&
				Array.isArray(parsed.response.sources)
			) {
				this.setMemory(key, { timestamp: parsed.timestamp, response: parsed.response });
				return parsed.response;
			}
		} catch {
			// Cache miss or unreadable entry
		}
		return null;
	}

	async set(key: string, response: SearchResponse): Promise<void> {
		if (!isCacheEnabled()) return;
		const entry: CacheEntry = { timestamp: Date.now(), response };
		this.setMemory(key, entry);

		const dir = resolveCacheDir();
		const filePath = path.join(dir, `${key}.json`);
		const tmpPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
		try {
			await fs.mkdir(dir, { recursive: true });
			await fs.writeFile(tmpPath, JSON.stringify(entry), "utf8");
			await fs.rename(tmpPath, filePath);
		} catch {
			await fs.unlink(tmpPath).catch(() => undefined);
		}
	}

	private setMemory(key: string, entry: CacheEntry): void {
		if (this.memory.has(key)) {
			this.memory.delete(key);
		} else if (this.memory.size >= MAX_MEMORY_CACHE_ENTRIES) {
			const oldest = this.memory.keys().next().value;
			if (oldest !== undefined) this.memory.delete(oldest);
		}
		this.memory.set(key, entry);
	}
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) {
		return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => {
			reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(val) => {
				signal.removeEventListener("abort", onAbort);
				resolve(val);
			},
			(err) => {
				signal.removeEventListener("abort", onAbort);
				reject(err);
			},
		);
	});
}

interface FlightEntry<T> {
	promise: Promise<T>;
	controller: AbortController;
	waiters: number;
}

export class SingleflightGroup<T> {
	private readonly inflight = new Map<string, FlightEntry<T>>();

	run(key: string, signal: AbortSignal | undefined, fn: (flightSignal: AbortSignal) => Promise<T>): Promise<T> {
		let entry = this.inflight.get(key);
		if (!entry) {
			const controller = new AbortController();
			const promise = fn(controller.signal).finally(() => {
				this.inflight.delete(key);
			});
			entry = { promise, controller, waiters: 0 };
			this.inflight.set(key, entry);
		}

		entry.waiters++;
		let released = false;
		const releaseWaiter = (reason?: unknown) => {
			if (released) return;
			released = true;
			entry!.waiters = Math.max(0, entry!.waiters - 1);
			if (entry!.waiters === 0 && !entry!.controller.signal.aborted) {
				entry!.controller.abort(reason ?? new DOMException("Aborted", "AbortError"));
			}
		};

		if (signal?.aborted) {
			releaseWaiter(signal.reason);
			return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
		}

		const onAbort = () => releaseWaiter(signal?.reason);
		signal?.addEventListener("abort", onAbort, { once: true });

		return raceWithAbort(entry.promise, signal).finally(() => {
			signal?.removeEventListener("abort", onAbort);
			if (!released) {
				released = true;
				entry!.waiters = Math.max(0, entry!.waiters - 1);
			}
		});
	}
}

interface LimiterConfig {
	concurrency: number;
	minSpacingMs: number;
}

interface LimiterState {
	active: number;
	lastStartAt: number;
	queue: Array<() => void>;
	timer: ReturnType<typeof setTimeout> | null;
}

function getLimiterConfig(providerId: SearchProviderId): LimiterConfig {
	switch (providerId) {
		case "duckduckgo": {
			const raw = Number(process.env.PI_WEB_SEARCH_DDG_MIN_SPACING_MS);
			const minSpacingMs = Number.isFinite(raw) && raw >= 0 ? raw : 350;
			return { concurrency: 1, minSpacingMs };
		}
		case "exa":
			return { concurrency: 2, minSpacingMs: 100 };
		case "searxng":
			return { concurrency: 4, minSpacingMs: 0 };
		default:
			return { concurrency: 4, minSpacingMs: 0 };
	}
}

export class ProviderLimiter {
	private readonly states = new Map<SearchProviderId, LimiterState>();

	private getState(id: SearchProviderId): LimiterState {
		let state = this.states.get(id);
		if (!state) {
			state = { active: 0, lastStartAt: 0, queue: [], timer: null };
			this.states.set(id, state);
		}
		return state;
	}

	clear(): void {
		for (const state of this.states.values()) {
			if (state.timer) {
				clearTimeout(state.timer);
				state.timer = null;
			}
		}
		this.states.clear();
	}

	private drain(id: SearchProviderId): void {
		const state = this.getState(id);
		const cfg = getLimiterConfig(id);

		while (state.queue.length > 0 && state.active < cfg.concurrency) {
			const now = performance.now();
			const waitMs = cfg.minSpacingMs > 0 ? state.lastStartAt + cfg.minSpacingMs - now : 0;
			if (waitMs > 0) {
				if (!state.timer) {
					state.timer = setTimeout(() => {
						state.timer = null;
						this.drain(id);
					}, waitMs);
					(state.timer as unknown as { unref?: () => void }).unref?.();
				}
				return;
			}
			const next = state.queue.shift()!;
			state.active++;
			state.lastStartAt = performance.now();
			next();
		}
	}

	async run<T>(id: SearchProviderId, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
		if (signal?.aborted) {
			throw signal.reason ?? new DOMException("Aborted", "AbortError");
		}
		const state = this.getState(id);
		await new Promise<void>((resolve, reject) => {
			let settled = false;
			const onAbort = () => {
				if (settled) return;
				settled = true;
				const idx = state.queue.indexOf(grant);
				if (idx !== -1) state.queue.splice(idx, 1);
				reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
			};
			const grant = () => {
				if (settled) {
					state.active = Math.max(0, state.active - 1);
					this.drain(id);
					return;
				}
				settled = true;
				signal?.removeEventListener("abort", onAbort);
				resolve();
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			state.queue.push(grant);
			this.drain(id);
		});

		try {
			return await fn();
		} finally {
			state.active = Math.max(0, state.active - 1);
			this.drain(id);
		}
	}
}
