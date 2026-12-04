import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const AUTH_VARS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"] as const;

/**
 * Load a project .env file, letting it WIN over variables inherited from the
 * parent process.
 *
 * Why not process.loadEnvFile()? It never overrides existing variables. Tools
 * that launch this program (IDEs, the Claude desktop app, CI runners) can pass
 * down their own ANTHROPIC_* variables, and then your .env key would be
 * silently ignored and requests could go to someone else's endpoint.
 *
 * If .env sets any Anthropic auth variable, the inherited auth variables it
 * doesn't set are removed, so the SDK uses exactly what .env says.
 *
 * Returns the names of the variables that were loaded.
 */
export function loadProjectEnv(file: string, env: NodeJS.ProcessEnv = process.env): string[] {
  if (!existsSync(file)) return [];
  const fromFile = parseEnv(readFileSync(file, "utf8")) as Record<string, string>;

  if (AUTH_VARS.some((k) => fromFile[k])) {
    for (const k of AUTH_VARS) if (!fromFile[k]) delete env[k];
  }
  for (const [k, v] of Object.entries(fromFile)) env[k] = v;
  return Object.keys(fromFile);
}
