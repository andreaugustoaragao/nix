import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

let registered = false;

export function registerPiExtensionHooks(): void {
	if (registered) return;
	const modules = process.env.PI_EXTENSION_NODE_MODULES;
	if (!modules) {
		throw new Error("PI_EXTENSION_NODE_MODULES must point to the pinned Pi node_modules");
	}
	const parentURL = pathToFileURL(join(modules, "..", "package.json")).href;
	registerHooks({
		resolve(specifier, context, next) {
			try {
				return next(specifier, context);
			} catch (error) {
				if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.includes(":")) {
					throw error;
				}
				if (specifier.includes("/dist/")) {
					return next(pathToFileURL(join(modules, specifier)).href, context);
				}
				return next(specifier, { ...context, parentURL });
			}
		},
	});
	registered = true;
}

registerPiExtensionHooks();
