#!/usr/bin/env node
// The release gate for a tree pi runs through its own loader, nothing compiles here.
// A wrong parameter type, a bad import or a name pi never exports shows up as an error row.
// pi exposes no main entry and keeps the loader outside its exports map, so the package is
// found by directory and the loader is imported as a file url, the way a manual check reaches it.
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const tail = path.join("dist", "core", "extensions", "loader.js");
const pkg = path.join("@earendil-works", "pi-coding-agent");
const dirs = [
	path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "node_modules", pkg), // npm install in CI
	process.env.PI_PACKAGE_DIR, // documented override for store paths
	path.join(os.homedir(), ".npm-global", "lib", "node_modules", pkg),
	path.join("/usr/local/lib/node_modules", pkg),
	path.join("/usr/lib/node_modules", pkg),
];
const hit = dirs.filter(Boolean).map((d) => path.join(d, tail)).find((f) => existsSync(f));
if (!hit) {
	console.error("cannot find pi's extension loader, run npm install or set PI_PACKAGE_DIR");
	process.exit(1);
}
const { loadExtensions, createExtensionRuntime } = await import(pathToFileURL(hit).href);
const ext = fileURLToPath(new URL("../extensions/shiko.ts", import.meta.url));
const r = await loadExtensions([ext], process.cwd(), undefined, createExtensionRuntime());
if (r.errors.length) {
	for (const e of r.errors) console.error(String((e && e.message) || e));
	process.exit(1);
}
console.log(`loaded ${r.extensions.length} extension through pi's own loader, no errors`);
