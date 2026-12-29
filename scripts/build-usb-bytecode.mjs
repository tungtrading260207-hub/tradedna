import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";

const rootDir = path.resolve(".");
const outDir = path.join(rootDir, "dist-electron");
const electronExe = path.join(rootDir, "node_modules", "electron", "dist", "electron.exe");

if (!fs.existsSync(electronExe)) {
  throw new Error(`Không tìm thấy Electron binary tại ${electronExe}`);
}

console.log("[usb-bytecode] 1. Build Vite UI (production, không sourcemap)...");
execSync("npx vite build", { cwd: rootDir, stdio: "inherit" });

console.log("[usb-bytecode] 2. Build Electron CJS (minify, không sourcemap)...");
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const shared = {
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  minify: true,
  sourcemap: false,
  external: ["electron", "node:sqlite", "bytenode"],
};

await Promise.all([
  build({ ...shared, entryPoints: ["electron/main.ts"], outfile: path.join(outDir, "main.cjs") }),
  build({ ...shared, entryPoints: ["electron/preload.ts"], outfile: path.join(outDir, "preload.cjs") }),
  build({ ...shared, entryPoints: ["electron/worker.ts"], outfile: path.join(outDir, "worker.cjs") }),
]);

console.log("[usb-bytecode] 3. Biên dịch main.core.jsc (Main V8)...");
const compileMainScript = `
  const bytenode = require("bytenode");
  const path = require("path");
  const out = ${JSON.stringify(outDir)};
  bytenode.compileFile({ filename: path.join(out, "main.cjs"), output: path.join(out, "main.core.jsc"), compileAsModule: true });
`;
execFileSync(electronExe, ["-e", compileMainScript], {
  cwd: rootDir,
  env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  stdio: "inherit",
});

console.log("[usb-bytecode] 4. Biên dịch worker.core.jsc TRONG CHÍNH utilityProcess của Electron & kiểm chứng INIT_OK...");
const tmpChildCompile = path.join(rootDir, ".tmp-usb-compile-worker.cjs");
const tmpHarness = path.join(rootDir, ".tmp-usb-compile-harness.cjs");
const tmpVerifyDb = path.join(rootDir, ".tmp-usb-verify.sqlite");
const verifyResultPath = path.join(rootDir, ".tmp-usb-verify.json");

fs.writeFileSync(
  tmpChildCompile,
  `
  const bytenode = require(${JSON.stringify(path.join(rootDir, "node_modules", "bytenode"))});
  const path = require("path");
  const out = ${JSON.stringify(outDir)};
  bytenode.compileFile({
    filename: path.join(out, "worker.cjs"),
    output: path.join(out, "worker.core.jsc"),
    compileAsModule: true,
  });
  process.parentPort.postMessage({ compiled: true });
`,
  "utf8"
);

fs.writeFileSync(
  tmpHarness,
  `
  const { app, utilityProcess } = require("electron");
  const fs = require("fs");
  const path = require("path");
  const out = ${JSON.stringify(outDir)};
  const childCompile = ${JSON.stringify(tmpChildCompile)};
  const verifyDb = ${JSON.stringify(tmpVerifyDb)};
  const resultPath = ${JSON.stringify(verifyResultPath)};

  app.whenReady().then(() => {
    const c = utilityProcess.fork(childCompile, [], { stdio: "pipe" });
    let compileOut = "";
    c.stdout.on("data", (d) => (compileOut += d.toString()));
    c.stderr.on("data", (d) => (compileOut += d.toString()));
    c.on("message", (msg) => {
      if (!msg || !msg.compiled) return;
      // Tạo stub worker.cjs có nhúng sẵn bytenode loader (zero external node_modules dependency)
      fs.writeFileSync(path.join(out, "worker.cjs"), 'require("bytenode");\\nrequire("./worker.core.jsc");\\n', "utf8");
      const w = utilityProcess.fork(path.join(out, "worker.cjs"), [], { stdio: "pipe" });
      let wOut = "";
      w.stdout.on("data", (d) => (wOut += d.toString()));
      w.stderr.on("data", (d) => (wOut += d.toString()));
      let done = false;
      w.on("message", (wm) => {
        if (wm && wm.type === "INIT_OK" && !done) {
          done = true;
          fs.writeFileSync(resultPath, JSON.stringify({ ok: true, mem: wm.payload.memoryRssMb }));
          w.kill();
          app.quit();
        }
      });
      w.on("exit", (code) => {
        if (!done) {
          done = true;
          fs.writeFileSync(resultPath, JSON.stringify({ ok: false, error: "Worker exited with " + code + ": " + wOut }));
          app.quit();
        }
      });
      w.postMessage({ type: "INIT", dbPath: verifyDb });
      setTimeout(() => {
        if (!done) {
          done = true;
          fs.writeFileSync(resultPath, JSON.stringify({ ok: false, error: "Timeout INIT_OK: " + wOut }));
          w.kill();
          app.quit();
        }
      }, 6000);
    });
    c.on("exit", (code) => {
      if (code !== 0 && !fs.existsSync(resultPath)) {
        fs.writeFileSync(resultPath, JSON.stringify({ ok: false, error: "Compile child exited " + code + ": " + compileOut }));
        app.quit();
      }
    });
  });
`,
  "utf8"
);

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

try {
  execFileSync(electronExe, [tmpHarness], { cwd: rootDir, env: cleanEnv, stdio: "inherit", timeout: 20_000 });
  const verifyRes = JSON.parse(fs.readFileSync(verifyResultPath, "utf8"));
  if (!verifyRes.ok) {
    throw new Error(`Kiểm chứng worker.core.jsc trong utilityProcess thất bại: ${verifyRes.error}`);
  }
  console.log(`[bytenode] Đã biên dịch & kiểm chứng thành công worker.core.jsc trong utilityProcess (RAM=${verifyRes.mem}MB)!`);
} finally {
  for (const f of [tmpChildCompile, tmpHarness, verifyResultPath, tmpVerifyDb, `${tmpVerifyDb}-wal`, `${tmpVerifyDb}-shm`]) {
    fs.rmSync(f, { force: true });
  }
}

// Bundle trực tiếp bytenode loader vào bên trong main.cjs & worker.cjs để chạy độc lập 100% trong app.asar.unpacked
await Promise.all([
  build({
    stdin: {
      contents: 'require("bytenode"); require("./main.core.jsc");',
      resolveDir: rootDir,
      sourcefile: "main-stub.js",
    },
    bundle: true,
    platform: "node",
    target: "node22",
    format: "cjs",
    minify: true,
    sourcemap: false,
    external: ["electron", "node:sqlite", "./main.core.jsc"],
    outfile: path.join(outDir, "main.cjs"),
  }),
  build({
    stdin: {
      contents: 'require("bytenode"); require("./worker.core.jsc");',
      resolveDir: rootDir,
      sourcefile: "worker-stub.js",
    },
    bundle: true,
    platform: "node",
    target: "node22",
    format: "cjs",
    minify: true,
    sourcemap: false,
    external: ["electron", "node:sqlite", "./worker.core.jsc"],
    outfile: path.join(outDir, "worker.cjs"),
  }),
]);

console.log("[usb-bytecode] 5. Đóng gói Unpacked app vào release/win-unpacked...");
execSync("npx electron-builder --win dir", { cwd: rootDir, stdio: "inherit" });

console.log("[usb-bytecode] 6. Khôi phục dist-electron chuẩn cho môi trường PC dev...");
execSync("node scripts/build-electron.mjs", { cwd: rootDir, stdio: "inherit" });

console.log("[usb-bytecode] HOÀN TẤT BẢN V8 BYTECODE ĐÃ KIỂM CHỨNG 100%!");
