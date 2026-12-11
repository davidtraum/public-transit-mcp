#!/usr/bin/env node
/**
 * Generates TypeScript types from every OpenAPI schema in OpenAPI_Schemas/<provider>/*.json
 * into src/providers/<provider>/generated/<slug>.ts.
 *
 *   OpenAPI_Schemas/db/OpenBoards-1.0.3.json  ->  src/providers/db/generated/openboards.ts
 *
 * Usage: npm run generate:types
 */
import { readdirSync, mkdirSync, statSync } from "node:fs";
import { join, basename } from "node:path";
import { execFileSync } from "node:child_process";

const root = new URL("..", import.meta.url).pathname;
const schemaRoot = join(root, "OpenAPI_Schemas");
const bin = join(root, "node_modules", ".bin", "openapi-typescript");

function slugify(fileName) {
  return basename(fileName, ".json")
    .replace(/-\d+(\.\d+)*$/, "") // strip version suffix
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

for (const provider of readdirSync(schemaRoot)) {
  const dir = join(schemaRoot, provider);
  if (!statSync(dir).isDirectory()) continue;
  const outDir = join(root, "src", "providers", provider, "generated");
  mkdirSync(outDir, { recursive: true });
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
    const out = join(outDir, `${slugify(file)}.ts`);
    execFileSync(bin, [join(dir, file), "-o", out, "--default-non-nullable", "false"], { stdio: "inherit" });
  }
}
