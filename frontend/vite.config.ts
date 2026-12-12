import { resolve } from "node:path";
import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";
import wasm from "vite-plugin-wasm";

// The app imports the same transaction builders the tests use, from
// ../off-chain/src, so there is one implementation of every transaction.
// `dedupe` makes those files use this folder's single copy of MeshJS, pinned
// to the same versions as off-chain/package.json.
const offChain = resolve(__dirname, "../off-chain");

// /app serves app.html, in dev and preview the same as on Vercel (cleanUrls).
const cleanAppUrl = () => {
  const rewrite = (req: { url?: string }, _res: unknown, next: () => void) => {
    if (req.url && /^\/app\/?(\?|$)/.test(req.url)) req.url = req.url.replace(/^\/app\/?/, "/app.html");
    next();
  };
  return {
    name: "clean-app-url",
    configureServer(s: { middlewares: { use: (f: typeof rewrite) => void } }) { s.middlewares.use(rewrite); },
    configurePreviewServer(s: { middlewares: { use: (f: typeof rewrite) => void } }) { s.middlewares.use(rewrite); },
  };
};

// Koios' data responses carry no CORS header, so the browser talks to /koios
// here and this proxies it (vercel.json does the same in production).
const koiosNet = process.env.VITE_NETWORK || "preprod";
const koiosProxy = {
  "/koios": {
    target: `https://${koiosNet === "mainnet" ? "api" : koiosNet}.koios.rest`,
    changeOrigin: true,
    rewrite: (p: string) => p.replace(/^\/koios/, "/api/v1"),
  },
  // live ADA price for dollar amounts (vercel.json proxies it in production)
  "/price": {
    target: "https://api.coingecko.com",
    changeOrigin: true,
    rewrite: () => "/api/v3/simple/price?ids=cardano&vs_currencies=usd",
  },
};

export default defineConfig({
  plugins: [cleanAppUrl(), wasm(), nodePolyfills({ include: ["buffer", "process", "util", "stream", "events", "crypto"], globals: { Buffer: true, process: true, global: true } })],
  resolve: {
    alias: { "@foretell": resolve(offChain, "src") },
    // one copy of each library, whichever folder imports it
    dedupe: ["@meshsdk/core", "@meshsdk/core-cst", "@meshsdk/wallet", "@meshsdk/transaction", "@contracts-library/meshjs", "vite-plugin-node-polyfills"],
  },
  server: { fs: { allow: [resolve(__dirname, "..")] }, proxy: koiosProxy },
  preview: { proxy: koiosProxy },
  build: {
    // es2022 supports top-level await natively, which MeshJS's wasm needs
    target: "es2022",
    rollupOptions: { input: { main: resolve(__dirname, "index.html"), app: resolve(__dirname, "app.html") } },
  },
  optimizeDeps: { esbuildOptions: { target: "es2022" } },
});
