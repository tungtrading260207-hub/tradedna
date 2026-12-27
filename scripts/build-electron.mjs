import { build } from "esbuild";
import path from "node:path";
import fs from "node:fs";

const outDir = path.resolve("dist-electron");
fs.mkdirSync(outDir, { recursive: true });

const shared = {
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  sourcemap: true,
  external: ["electron", "node:sqlite"],
};

await Promise.all([
  build({
    ...shared,
    entryPoints: ["electron/main.ts"],
    outfile: path.join(outDir, "main.cjs"),
  }),
  build({
    ...shared,
    entryPoints: ["electron/preload.ts"],
    outfile: path.join(outDir, "preload.cjs"),
  }),
  build({
    ...shared,
    entryPoints: ["electron/worker.ts"],
    outfile: path.join(outDir, "worker.cjs"),
  }),
]);

console.log("[build-electron] Bien dich thanh cong dist-electron/{main,preload,worker}.cjs");
