import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import astro from "@astrojs/vite-plugin-astro";
import { createBuilder } from "vite";

const WORKER = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const relativeModuleIds = {
  name: "flatsearch:relative-module-ids",
  renderChunk: (code) => code.replaceAll(`${WORKER}/`, ""),
};

export async function buildPages() {
  const builder = await createBuilder({
    configFile: false,
    root: WORKER,
    logLevel: "warn",
    plugins: [astro(), relativeModuleIds],
    environments: {
      ssr: {
        resolve: { noExternal: true, conditions: ["workerd", "worker", "browser"] },
        build: {
          ssr: "pages/index.ts",
          outDir: "src/generated",
          emptyOutDir: false,
          copyPublicDir: false,
          minify: false,
          target: "es2023",
          rollupOptions: { output: { entryFileNames: "pages.mjs", codeSplitting: false } },
        },
      },
    },
  });
  await builder.build(builder.environments.ssr);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await buildPages();
