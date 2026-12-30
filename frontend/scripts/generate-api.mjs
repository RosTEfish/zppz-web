import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import openapiTS, { astToString, COMMENT_HEADER } from "openapi-typescript";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const frontendDir = resolve(scriptDir, "..");
const backendDir = resolve(frontendDir, "../backend-ts");
const outputPath = resolve(frontendDir, "src/api/generated.ts");
const checkOnly = process.argv.includes("--check");
const temporaryDir = await mkdtemp(resolve(tmpdir(), "zppz-openapi-"));
const schemaPath = resolve(temporaryDir, "openapi.json");

function exportSchema() {
  const bun = process.env.BUN || "bun";
  const result = spawnSync(bun, ["src/cli/exportOpenapi.ts", "--output", schemaPath], {
    cwd: backendDir,
    env: process.env,
    encoding: "utf8",
  });
  if (!result.error && result.status === 0) {
    const exported = JSON.parse(readFileSync(schemaPath, "utf8"));
    if (!exported?.info?.description?.includes("Bun backend route inventory") || !exported?.paths || !Object.keys(exported.paths).length) {
      throw new Error("Bun backend exported an unexpected OpenAPI document.");
    }
    return;
  }
  throw new Error("Unable to export OpenAPI schema from the Bun backend routes. Ensure Bun and backend-ts dependencies are installed.");
}

try {
  exportSchema();
  const nodes = await openapiTS(pathToFileURL(schemaPath));
  const generated = `${COMMENT_HEADER}${astToString(nodes)}`;
  if (checkOnly) {
    const current = await readFile(outputPath, "utf8").catch(() => "");
    if (current !== generated) {
      throw new Error("Generated OpenAPI types are stale. Run bun run generate:api and commit the result.");
    }
    console.log("Generated OpenAPI types are current.");
  } else {
    await writeFile(outputPath, generated, "utf8");
    console.log(`Generated ${outputPath}`);
  }
} finally {
  await rm(temporaryDir, { recursive: true, force: true });
}
