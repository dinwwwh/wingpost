import { join } from "node:path";
import type { WebAssets } from "../core/server";
import { iconFiles } from "./icons";

const NAMING = { entry: "[name].[ext]", chunk: "assets/[name]-[hash].[ext]", asset: "assets/[name]-[hash].[ext]" };

/** Bundles the web app with Bun.build. Used by `bun run dev` and by the build script. */
/** PWA links that point at files the server makes (not bundled), added after the bundler runs. */
export const PWA_HEAD = '<link rel="manifest" href="manifest.webmanifest"><link rel="icon" href="favicon.png" type="image/png"><link rel="apple-touch-icon" href="apple-touch-icon.png">';
export const withPwaHead = (html: string) => html.replace("</head>", PWA_HEAD + "</head>");

export async function buildWeb(outdir?: string) {
  const r = await Bun.build({
    entrypoints: [join(import.meta.dir, "index.html")],
    outdir,
    naming: NAMING,
    publicPath: "./",
    minify: !!outdir,
    sourcemap: outdir ? "none" : "inline",
    target: "browser",
    define: { "process.env.NODE_ENV": JSON.stringify(outdir ? "production" : "development") },
  });
  if (!r.success) throw new AggregateError(r.logs, "Web build failed");
  return r;
}

/** Service worker, kept at a fixed path so its scope is the base path. */
async function serviceWorker(version: string): Promise<Blob> {
  const src = await Bun.file(join(import.meta.dir, "sw.js")).text();
  return new Blob([src.replace("__VERSION__", version)], { type: "text/javascript" });
}

export async function loadWebAssets(): Promise<WebAssets> {
  // Compiled binary: use the assets embedded by scripts/build.ts. From source: build fresh.
  if (Bun.embeddedFiles.length > 0 && !process.env.WINGPOST_DEV) {
    try {
      // Written by scripts/build.ts; embedded into the compiled binary.
      // @ts-ignore: only exists after a build
      const gen = await import("./.generated/assets");
      return gen.webAssets();
    } catch {}
  }
  const r = await buildWeb();
  const files = iconFiles();
  let indexHtml = "";
  for (const o of r.outputs) {
    const rel = o.path.replace(/^\.?\//, "").replace(/^.*?(assets\/)/, "$1");
    if (o.path.endsWith(".html")) indexHtml = withPwaHead(await o.text());
    else files.set(rel, new Blob([await o.arrayBuffer()], { type: o.type.split(";")[0] }));
  }
  files.set("sw.js", await serviceWorker(`dev-${Date.now()}`));
  return { indexHtml, files };
}
