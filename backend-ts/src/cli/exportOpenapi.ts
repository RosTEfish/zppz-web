import { resolve } from "node:path";

const snapshot = resolve(import.meta.dir, "../../openapi.snapshot.json");
const output = process.argv.includes("--output") ? process.argv[process.argv.indexOf("--output") + 1] : null;
const text = await Bun.file(snapshot).text();
if (output) await Bun.write(output, text);
else process.stdout.write(text);
