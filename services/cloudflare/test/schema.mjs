import { DatabaseSync } from "node:sqlite";
import { getMigrations } from "better-auth/db/migration";
import { plugins } from "../src/plugins.ts";

const db = new DatabaseSync(":memory:");
const { compileMigrations } = await getMigrations({
  database: db, plugins: plugins(), rateLimit: { storage: "database" },
});
console.log(await compileMigrations());
