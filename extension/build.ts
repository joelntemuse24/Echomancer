import { build } from "esbuild";
import { copyFile, mkdir, writeFile, readFile } from "node:fs/promises";
import { READER_NAME } from "../src/lib/reader/name";

async function bundle() {
  const outdir = "extension/dist";
  await mkdir(outdir, { recursive: true });
  await build({
    entryPoints: ["worker", "content", "audio", "popup"].map(name => `extension/src/${name}.ts`),
    bundle: true, format: "iife", outdir, target: "chrome116",
    define: { SONALIT_ICON: JSON.stringify(`data:image/png;base64,${await readFile("public/icon-192.png", "base64")}`) },
  });
  await build({ entryPoints: ["extension/src/pdf-worker.ts"], bundle: true, format: "esm", outdir, target: "chrome116" });
  const matches = ["http://*/*", "https://*/*"];
  const manifest = {
    manifest_version: 3, minimum_chrome_version: "116", name: READER_NAME, version: "0.1.0",
    description: "Read selected text or the current article aloud with your Sonalit voice.",
    icons: { 192: "icon.png" },
    permissions: ["storage", "identity", "offscreen", "contextMenus", "activeTab", "webNavigation"],
    host_permissions: [...matches, "file:///*"],
    action: { default_popup: "popup.html", default_title: READER_NAME },
    options_ui: { page: "popup.html", open_in_tab: true },
    commands: { read: { suggested_key: { default: "Alt+Shift+S" }, description: "Read with Sonalit" } },
    background: { service_worker: "worker.js" },
    content_scripts: [{ matches, js: ["content.js"] }],
  };
  await copyFile("public/icon-192.png", `${outdir}/icon.png`);
  await writeFile(`${outdir}/manifest.json`, JSON.stringify(manifest, null, 2));
  for (const name of ["audio", "popup"]) {
    await writeFile(`${outdir}/${name}.html`, `<!doctype html><meta charset="utf-8"><title>${READER_NAME}</title><body><script src="${name}.js"></script>`);
  }
}
void bundle();
