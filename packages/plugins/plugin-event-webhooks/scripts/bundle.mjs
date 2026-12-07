// Bundles the worker and the manifest into self-contained dist/worker.js and dist/manifest.js. A plugin installed by
// path (`paperclipai plugin install <dir>`) runs under the packaged Paperclip server, where this package's workspace
// links to @paperclipai/plugin-sdk and @paperclipai/shared (TypeScript sources) don't resolve. Bundling also carries
// the fork's SDK, which has `ctx.issues.workProducts`, so the plugin needs no published SDK release.
import esbuild from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

for (const entry of ["worker", "manifest"]) {
  await esbuild.build({
    entryPoints: [path.join(packageRoot, `src/${entry}.ts`)],
    outfile: path.join(packageRoot, `dist/${entry}.js`),
    bundle: true,
    format: "esm",
    platform: "node",
    target: ["node24"],
    sourcemap: true,
    // Bundled CommonJS dependencies may call require(); give the ESM bundle one.
    banner: { js: "import { createRequire as __pcCreateRequire } from 'node:module'; const require = __pcCreateRequire(import.meta.url);" },
    logLevel: "warning",
  });
}
console.log("bundled dist/worker.js and dist/manifest.js");
