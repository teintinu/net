import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

mkdirSync("public", { recursive: true });
copyFileSync("web/index.html", "public/index.html");
const frontend = await Bun.build({
  entrypoints: ["./web/main.tsx"],
  outdir: "./public",
  target: "browser",
  minify: true,
  naming: {
    entry: "app.js",
    chunk: "[name]-[hash].js",
    asset: "[name]-[hash].[ext]",
  },
});
if (!frontend.success) {
  for (const log of frontend.logs) console.error(log);
  throw new Error("Falha ao compilar a SPA.");
}

const tailwind = spawnSync(
  "./node_modules/.bin/tailwindcss",
  ["-i", "./web/styles.css", "-o", "./public/app.css", "--minify"],
  { stdio: "inherit" },
);
if (tailwind.error) throw tailwind.error;
if (tailwind.status !== 0) throw new Error("Falha ao compilar Tailwind CSS.");

const jsHash = assetHash("./public/app.js");
const cssHash = assetHash("./public/app.css");
const html = readFileSync("./public/index.html", "utf8")
  .replace('href="/app.css"', `href="/app.css?v=${cssHash}"`)
  .replace('src="/app.js"', `src="/app.js?v=${jsHash}"`);
writeFileSync("./public/index.html", html);

function assetHash(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 12);
}
