/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Theme-native floating OMP TUI overlay for the Conversation Outline navigator.
 *
 * Uses `@oh-my-pi/pi-tui` reactive JSX nodes so the overlay renders crisply in
 * both plain terminals and Tern's native TSP surface.
 */

import type { ExtensionUiHost } from "@oh-my-pi/pi-coding-agent";
import { onCleanup, signal } from "@oh-my-pi/pi-tui";
import {
	createOutlineOverlayController,
	formatOutlineTime,
	formatTurnMetaLine,
	type OutlineOverlayCallbacks,
	type OutlineOverlayController,
	type OutlineOverlaySnapshot,
	type OutlineViewData,
} from "./controller.ts";
import { formatDuration, truncateText, type OutlineToolErrorEntry, type ResolvedOutlineTurn } from "../../outline-ext/model.ts";

interface TextSpan {
	t: string;
	s?: string;
}

function buildTurnRowSpans(
	item: ResolvedOutlineTurn,
	isSelected: boolean,
	maxDurMs: number,
	wide: boolean,
): TextSpan[] {
	const { turn, summary } = item;
	const spans: TextSpan[] = [];
	spans.push({ t: isSelected ? "▸ " : "  ", s: isSelected ? "accent strong" : "dim" });
	spans.push({
		t: `${turn.index}. ${summary.topic}`,
		s: isSelected ? "accent strong" : "strong",
	});
	const toolErrCount = turn.toolErrors?.length ?? 0;
	if (toolErrCount > 0) {
		spans.push({ t: ` ✗${toolErrCount}`, s: "error strong" });
	} else if (turn.hasError) {
		spans.push({ t: " !", s: "error strong" });
	}
	if (turn.durationMs && turn.durationMs > 0 && wide) {
		const filled = Math.max(1, Math.min(5, Math.round((turn.durationMs / maxDurMs) * 5)));
		spans.push({ t: ` ${"█".repeat(filled)}`, s: turn.hasError ? "error" : "accent" });
		if (filled < 5) spans.push({ t: "░".repeat(5 - filled), s: "dim" });
	}
	const dur = turn.durationMs !== undefined ? formatDuration(turn.durationMs) : "";
	if (dur) spans.push({ t: ` ${dur}`, s: "accent" });
	const time = formatOutlineTime(turn.timestamp);
	if (time) spans.push({ t: ` ${time}`, s: "dim" });
	return spans;
}

function renderTurnDetail(item: ResolvedOutlineTurn | undefined) {
	if (!item) {
		return <text spans={[{ t: "  Select a turn to inspect.", s: "muted" }]} />;
	}
	const { turn, summary } = item;
	const promptPreview = truncateText(turn.userPrompt, 800);
	const responsePreview = turn.assistantText ? truncateText(turn.assistantText, 1200) : "";

	return (
		<col gap="xs">
			<text spans={[{ t: `Turn ${turn.index}: ${summary.topic}`, s: "accent strong" }]} wrap="word" />
			<text spans={[{ t: formatTurnMetaLine(item), s: "dim" }]} wrap="truncate" />
			<rule />
			<text spans={[{ t: "Prompt", s: "toolTitle strong" }]} />
			<text spans={[{ t: promptPreview, s: "text" }]} wrap="word" />
			{turn.touchedFiles.length > 0 ? (
				<col>
					<spacer size="xs" />
					<text spans={[{ t: "Touched Files", s: "toolTitle strong" }]} />
					<text spans={[{ t: turn.touchedFiles.join(", "), s: "muted" }]} wrap="word" />
				</col>
			) : null}
			{responsePreview ? (
				<col>
					<spacer size="xs" />
					<text spans={[{ t: "Response", s: "toolTitle strong" }]} />
					<text spans={[{ t: responsePreview, s: "text" }]} wrap="word" />
				</col>
			) : null}
			{turn.toolErrors.length > 0 ? (
				<col>
					<spacer size="xs" />
					<text spans={[{ t: `Tool Errors (${turn.toolErrors.length})`, s: "error strong" }]} />
					{turn.toolErrors.slice(0, 4).map((err) => (
						<col key={err.toolCallId}>
							<text
								spans={[
									{ t: `✗ ${err.tool}${err.target ? ` ${err.target}` : ""}`, s: "error" },
								]}
								wrap="truncate"
							/>
							<text spans={[{ t: `  ${err.snippet}`, s: "dim" }]} wrap="word" />
						</col>
					))}
				</col>
			) : turn.hasError && turn.errorText ? (
				<col>
					<spacer size="xs" />
					<text spans={[{ t: "Error", s: "error strong" }]} />
					<text spans={[{ t: turn.errorText, s: "error" }]} wrap="word" />
				</col>
			) : null}
		</col>
	);
}

function renderErrorDetail(err: OutlineToolErrorEntry | undefined) {
	if (!err) {
		return <text spans={[{ t: "  Select a tool error to inspect.", s: "muted" }]} />;
	}
	return (
		<col gap="xs">
			<text
				spans={[{ t: `✗ ${err.tool}${err.target ? ` · ${err.target}` : ""}`, s: "error strong" }]}
				wrap="word"
			/>
			<text spans={[{ t: `Turn ${err.turnIndex}: ${err.topic}`, s: "dim" }]} wrap="truncate" />
			<rule />
			{err.argsText ? (
				<col>
					<text spans={[{ t: "Arguments", s: "toolTitle strong" }]} />
					<text spans={[{ t: truncateText(err.argsText, 500), s: "text" }]} wrap="word" />
					<spacer size="xs" />
				</col>
			) : null}
			<text spans={[{ t: "Error Output", s: "error strong" }]} />
			<text spans={[{ t: truncateText(err.output || err.snippet, 1200), s: "error" }]} wrap="word" />
		</col>
	);
}

function renderTurnsList(snap: OutlineOverlaySnapshot, ctrl: OutlineOverlayController, visibleRows: number, wide: boolean) {
	if (snap.filteredTurns.length === 0) {
		return (
			<text
				spans={[{ t: snap.filterQuery ? "  No matching turns." : "  No turns yet.", s: "muted" }]}
			/>
		);
	}
	const end = Math.min(snap.filteredTurns.length, snap.scrollOffset + visibleRows);
	const slice = snap.filteredTurns.slice(snap.scrollOffset, end);
	return (
		<col>
			{slice.map((item, offset) => {
				const idx = snap.scrollOffset + offset;
				const isSelected = idx === snap.selectedIndex;
				return (
					<col
						key={item.turn.userEntryId}
						actions={{ click: `select-${idx}` }}
						onAction={() => ctrl.selectIndex(idx)}
					>
						<text spans={buildTurnRowSpans(item, isSelected, snap.maxDurMs, wide)} wrap="truncate" />
						{!snap.compact && item.summary.bullets.length > 0
							? item.summary.bullets.map((bullet, bIdx) => (
									<text
										key={`${item.turn.userEntryId}-b-${bIdx}`}
										spans={[
											{ t: "     • ", s: "muted" },
											{ t: bullet, s: "dim" },
										]}
										wrap="truncate"
									/>
								))
							: null}
					</col>
				);
			})}
		</col>
	);
}

function renderErrorsList(snap: OutlineOverlaySnapshot, ctrl: OutlineOverlayController, visibleRows: number) {
	if (snap.filteredErrors.length === 0) {
		return (
			<text
				spans={[
					{
						t: snap.filterQuery ? "  No matching tool errors." : "  No tool errors in this session.",
						s: "muted",
					},
				]}
			/>
		);
	}
	const end = Math.min(snap.filteredErrors.length, snap.scrollOffset + visibleRows);
	const slice = snap.filteredErrors.slice(snap.scrollOffset, end);
	return (
		<col>
			{slice.map((err, offset) => {
				const idx = snap.scrollOffset + offset;
				const isSelected = idx === snap.selectedIndex;
				return (
					<col
						key={`${err.userEntryId}-${err.toolCallId}-${idx}`}
						actions={{ click: `select-err-${idx}` }}
						onAction={() => ctrl.selectIndex(idx)}
					>
						<text
							spans={[
								{ t: isSelected ? "▸ " : "  ", s: isSelected ? "error strong" : "dim" },
								{
									t: `T${err.turnIndex} · ${err.tool}${err.target ? ` ${err.target}` : ""}`,
									s: isSelected ? "error strong" : "error",
								},
							]}
							wrap="truncate"
						/>
						<text spans={[{ t: `     ${err.snippet}`, s: "dim" }]} wrap="truncate" />
					</col>
				);
			})}
		</col>
	);
}

export function createOutlineOverlayView(
	ui: ExtensionUiHost,
	getData: () => OutlineViewData,
	cb: OutlineOverlayCallbacks,
	options?: {
		initialView?: "turns" | "errors";
		onBindRefresh?: (notify: () => void) => () => void;
	},
) {
	const rev = signal(0);
	const bump = () => rev.set(rev() + 1);
	const ctrl = createOutlineOverlayController(getData, cb, bump, {
		initialView: options?.initialView,
	});

	if (options?.onBindRefresh) {
		const unbind = options.onBindRefresh(() => ctrl.notifyDataChanged());
		onCleanup(unbind);
	}

	return (
		<col onKey={ctrl.handleKey}>
			{() => {
				rev();
				const size = ui.size?.() ?? { columns: 100, rows: 30 };
				const wide = size.columns >= 100;
				const listCapacity = Math.max(4, Math.min(12, Math.floor((size.rows - 10) / (ctrl.getSnapshot().compact ? 1 : 3))));
				const snap = ctrl.getSnapshot(listCapacity);

				const countLabel = snap.filterQuery
					? `${snap.filteredTurns.length}/${snap.totalTurns} turns`
					: `${snap.totalTurns} turn${snap.totalTurns === 1 ? "" : "s"}`;

				const head: TextSpan[] = [
					{ t: snap.errorsView ? "OUTLINE · ERRORS" : "OUTLINE", s: snap.errorsView ? "error strong" : "accent strong" },
					{ t: ` (${countLabel}`, s: "dim" },
				];
				if (snap.totalErrors > 0) {
					head.push({ t: " · ", s: "dim" });
					head.push({ t: `${snap.totalErrors} err`, s: "error strong" });
				}
				if (snap.timingLabel) {
					head.push({ t: ` · ${snap.timingLabel}`, s: "dim" });
				}
				head.push({ t: ")", s: "dim" });
				if (snap.refreshing) {
					head.push({ t: " · syncing…", s: "accent" });
				}

				const showSplit = size.columns >= 110 && !snap.detailMode;

				return (
					<card tone={snap.errorsView ? "error" : "accent"} head={head}>
						<col gap="xs">
							{snap.filterMode || snap.filterQuery ? (
								<col>
									<input
										key="outline-filter"
										variant="field"
										icon="search"
										clear={true}
										placeholder="filter turns, bullets, tools, errors…"
										text={() => {
											rev();
											return ctrl.getSnapshot().filterQuery;
										}}
										cursor={() => {
											rev();
											return ctrl.getSnapshot().filterQuery.length;
										}}
										onKey={ctrl.handleKey}
										onEdit={ctrl.handleFilterEdit}
										onAction={(act: string) => {
											if (act === "clear") ctrl.clearFilter();
										}}
									/>
									<rule />
								</col>
							) : null}

							{snap.errorsView ? (
								showSplit ? (
									<row gap="sm">
										<col>{renderErrorsList(snap, ctrl, listCapacity)}</col>
										<col>{renderErrorDetail(snap.selectedError)}</col>
									</row>
								) : snap.detailMode ? (
									renderErrorDetail(snap.selectedError)
								) : (
									renderErrorsList(snap, ctrl, listCapacity)
								)
							) : showSplit ? (
								<row gap="sm">
									<col>{renderTurnsList(snap, ctrl, listCapacity, wide)}</col>
									<col>{renderTurnDetail(snap.selectedTurn)}</col>
								</row>
							) : snap.detailMode ? (
								renderTurnDetail(snap.selectedTurn)
							) : (
								renderTurnsList(snap, ctrl, listCapacity, wide)
							)}

							<rule />
							<row justify="between" align="center" gap="sm">
								<text
									spans={[
										{
											t:
												(snap.errorsView
													? "e turns · ↑/↓ select · Enter detail · g jump · / filter · q close"
													: "↑/↓ select · Enter detail · g jump · / filter · c compact · r refresh · e errors · q close") +
												(snap.status ? ` · ${snap.status}` : ""),
											s: "dim",
										},
									]}
									wrap="truncate"
								/>
								<row gap="sm">
									{snap.totalErrors > 0 ? (
										<button
											text={snap.errorsView ? "Turns" : `Errors (${snap.totalErrors})`}
											variant={snap.errorsView ? "danger" : "quiet"}
											size="sm"
											actions={{ click: "errors" }}
											onAction={() => ctrl.toggleErrorsView()}
										/>
									) : null}
									{!snap.errorsView ? (
										<button
											text={snap.compact ? "Expand" : "Compact"}
											variant="quiet"
											size="sm"
											actions={{ click: "compact" }}
											onAction={() => ctrl.toggleCompact()}
										/>
									) : null}
									<button
										text="Refresh"
										variant="quiet"
										size="sm"
										actions={{ click: "refresh" }}
										onAction={() => ctrl.triggerRefresh()}
									/>
									<button
										text="Jump"
										variant="primary"
										size="sm"
										actions={{ click: "jump" }}
										onAction={() => ctrl.triggerJump()}
									/>
									<button
										text="Close"
										variant="quiet"
										size="sm"
										keys={["esc"]}
										actions={{ click: "close" }}
										onAction={() => ctrl.close()}
									/>
								</row>
							</row>
						</col>
					</card>
				);
			}}
		</col>
	);
}
