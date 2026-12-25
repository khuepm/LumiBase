import { defineConfig } from "tsup";

// One bundle per public entry: the root stays framework-free; `react` and
// `next` are only reached through their own subpaths and are never bundled.
export default defineConfig({
  entry: {
    index: "src/index.ts",
    auth: "src/auth/index.ts",
    server: "src/server.ts",
    react: "src/react.ts",
    next: "src/next.ts",
    oidc: "src/oidc.ts",
  },
  format: ["cjs", "esm"],
  dts: true,
  clean: true,
  external: ["react", "next", "next/server", "next/headers"],
});
