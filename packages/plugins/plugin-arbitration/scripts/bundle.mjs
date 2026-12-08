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
    banner: { js: "import { createRequire as __pcCreateRequire } from 'node:module'; const require = __pcCreateRequire(import.meta.url);" },
    logLevel: "warning",
  });
}

await esbuild.build({
  entryPoints: [path.join(packageRoot, "src/ui/index.tsx")],
  outfile: path.join(packageRoot, "dist/ui/index.js"),
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["es2022"],
  jsx: "automatic",
  sourcemap: true,
  external: ["react", "react-dom", "react/jsx-runtime", "@paperclipai/plugin-sdk/ui"],
  logLevel: "warning",
});
console.log("bundled dist/worker.js, dist/manifest.js and dist/ui/index.js");
