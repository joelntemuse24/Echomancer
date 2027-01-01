import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    "workers/**",
    "extension/dist/**",
    "scripts/oracle/**/*.cjs",
    // A pm2 app file: CommonJS by contract, like scripts/oracle's. It is
    // config, not project source, and `require` is how pm2 loads it.
    "scripts/kokoro/*.cjs",
    "src/lib/vendor/**",
  ]),
]);

export default eslintConfig;
