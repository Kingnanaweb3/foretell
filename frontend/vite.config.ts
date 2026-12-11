import { resolve } from "node:path";
import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";
import wasm from "vite-plugin-wasm";
import topLevelAwait from "vite-plugin-top-level-await";

// The app imports the same transaction builders the tests use, from
// ../off-chain/src, so there is one implementation of every transaction.
// `dedupe` makes those files use this folder's single copy of MeshJS, pinned
// to the same versions as off-chain/package.json.
const offChain = resolve(__dirname, "../off-chain");

export default defineConfig({
  plugins: [wasm(), topLevelAwait(), nodePolyfills({ include: ["buffer", "process", "util", "stream", "events", "crypto"], globals: { Buffer: true, process: true, global: true } })],
  resolve: {
    alias: { "@foretell": resolve(offChain, "src") },
    // one copy of each library, whichever folder imports it
    dedupe: ["@meshsdk/core", "@meshsdk/core-cst", "@meshsdk/wallet", "@meshsdk/transaction", "@contracts-library/meshjs", "vite-plugin-node-polyfills"],
  },
  server: { fs: { allow: [resolve(__dirname, "..")] } },
  build: {
    target: "es2022",
    rollupOptions: { input: { main: resolve(__dirname, "index.html"), app: resolve(__dirname, "app.html") } },
  },
  optimizeDeps: { esbuildOptions: { target: "es2022" } },
});
