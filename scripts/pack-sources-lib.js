// The part of the packer a test can run on one file: how a source becomes the JavaScript a package carries. The
// script beside this one compiles the whole project with it, and a test packs a single module into a temporary folder
// to check what a built install resolves, without waiting for the project to compile.
import { stripTypeScriptTypes } from "node:module";

/** The sources import each other with their `.ts` extension, which a `.js` file cannot resolve. */
export function toJavaScript(typescript) {
	const stripped = stripTypeScriptTypes(typescript);
	return stripped.replace(/(["'])(\.{1,2}\/[^"']*?)\.ts\1/g, "$1$2.js$1");
}
