import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "vite";

const JOIN = resolve(dirname(fileURLToPath(import.meta.url)), "..", "web", "join");

export async function buildJoin() {
  await build({
    configFile: false,
    root: JOIN,
    logLevel: "warn",
    publicDir: "public",
    build: {
      outDir: "dist",
      emptyOutDir: true,
      cssCodeSplit: false,
      modulePreload: false,
      target: "es2022",
      cssTarget: ["chrome111", "safari16.4", "firefox113"],
      rollupOptions: {
        input: resolve(JOIN, "src", "join.ts"),
        output: {
          entryFileNames: "join/assets/join.js",
          chunkFileNames: "join/assets/join-[name].js",
          assetFileNames: "join/assets/join[extname]",
        },
      },
    },
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await buildJoin();
