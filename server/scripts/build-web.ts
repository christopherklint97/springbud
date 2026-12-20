// Bundles the web recorder (web/) into dist/web: hashed JS and CSS, plus the static files.
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const out = join(root, "dist", "web");
rmSync(out, { recursive: true, force: true });

const result = await Bun.build({
	entrypoints: [join(root, "web", "index.html")],
	outdir: out,
	minify: true,
	naming: {
		entry: "[name].[ext]",
		chunk: "[name]-[hash].[ext]",
		asset: "[name]-[hash].[ext]",
	},
	target: "browser",
});
if (!result.success) {
	for (const m of result.logs) console.error(m);
	process.exit(1);
}
for (const f of ["icon.svg", "icon-180.png", "manifest.webmanifest"]) {
	cpSync(join(root, "web", f), join(out, f));
}
for (const o of result.outputs)
	console.log(o.path.slice(root.length + 1), o.size);
