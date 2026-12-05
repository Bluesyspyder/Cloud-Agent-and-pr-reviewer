// npm run db:migrate
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "@cloud-agent/core";
import { closePool, migrate } from "./client.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
loadProjectEnv(path.join(REPO_ROOT, ".env"));

await migrate();
console.log(`Migrated ${process.env.DATABASE_URL ?? "postgres://agent:agent@localhost:55432/cloud_agent"}`);
await closePool();
