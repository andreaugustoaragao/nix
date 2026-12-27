/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Compact mobile/phone HUD dock strip rendered below the OMP composer.
 * Hidden automatically via Tern CSS (`html.tn-widgets [data-role='omp.widget.tern-hud']`)
 * on desktop and iPad windows that display the native `#widgetbar` pills.
 */

import { signal } from "@oh-my-pi/pi-tui";
import { formatDockHudSpans, type TernHudSnapshot } from "./telemetry.ts";

export interface DockHudController {
	update: (snapshot: TernHudSnapshot) => void;
	render: () => unknown;
}

export function createDockHudController(): DockHudController {
	const current = signal<TernHudSnapshot | null>(null);

	return {
		update: (snapshot: TernHudSnapshot) => {
			current.set(snapshot);
		},
		render: () => (
			<row role="omp.widget.tern-hud" align="center" gap="sm">
				<text
					wrap="truncate"
					spans={() => {
						const snap = current();
						return snap ? formatDockHudSpans(snap, Date.now()) : [];
					}}
				/>
			</row>
		),
	};
}
