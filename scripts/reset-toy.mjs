// Copy fixtures/toy-shop to .scratch/toy-shop as a fresh git repo, so the
// agent never edits the original and you can `git -C .scratch/toy-shop diff`
// afterwards to see exactly what it changed.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = path.join(root, "fixtures", "toy-shop");
const dest = path.join(root, ".scratch", "toy-shop");

fs.rmSync(dest, { recursive: true, force: true });
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.cpSync(src, dest, { recursive: true });

const git = (...args) =>
  execFileSync("git", ["-c", "user.name=toy-shop", "-c", "user.email=toy-shop@example.invalid", ...args], {
    cwd: dest,
    stdio: "ignore",
  });
git("init", "-q", "-b", "main");
git("add", ".");
git("commit", "-q", "-m", "toy-shop with planted bugs");

console.log(`Fresh toy repo at ${path.relative(process.cwd(), dest)}`);
