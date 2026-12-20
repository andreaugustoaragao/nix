import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

function resolvePiNodeModules(): string {
	const modules = process.env.PI_EXTENSION_NODE_MODULES;
	if (!modules) {
		throw new Error("PI_EXTENSION_NODE_MODULES must point to the pinned Pi node_modules");
	}
	return modules;
}

export async function loadExtensionFromFactory(
	factory: ExtensionFactory,
	cwd: string,
	eventBus: unknown,
	runtime: unknown,
) {
	const loaderUrl = pathToFileURL(
		join(resolvePiNodeModules(), "@earendil-works/pi-coding-agent/dist/core/extensions/loader.js"),
	).href;
	const loader = await import(loaderUrl);
	return loader.loadExtensionFromFactory(factory, cwd, eventBus, runtime);
}
