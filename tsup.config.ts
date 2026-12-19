// `npm run build` and `npm run pack-release` keep their flags on the command line; this
// only embeds the build info `nexus --version [--json]` prints from (src/buildInfo.ts), read
// once at build time so a built nexus runs no git.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "tsup";
import { readBuildInfo } from "./src/buildInfo.js";

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  define: {
    __NEXUS_BUILD_INFO__: JSON.stringify(readBuildInfo({ nexusDir: root, sdkDir: "node_modules/murmur-sdk-ts" })),
  },
});
