import { getDb } from "../db/client.ts";
import { prepareDatabase } from "../db/prepare.ts";

await prepareDatabase(getDb());
console.log("prepare complete");
