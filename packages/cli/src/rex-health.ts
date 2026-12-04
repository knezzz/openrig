import path from "node:path";
import { homedir } from "node:os";
import { shellQuote } from "./cross-host-executor.js";

export interface RexHealthDeps {
  exists: (p: string) => boolean;
  exec: (cmd: string, opts?: { timeoutMs?: number }) => string;
  env?: NodeJS.ProcessEnv;
}

export interface RexHealthCheck { name: "rex"; status: "pass" | "fail"; message: string; reason?: string; fix?: string }

/** Where the Rex app keeps its CLI: the per-user server bundle, then the app itself. */
const BUNDLED = [
  ["Library", "Application Support", "com.superlogical.rex", "RexServer", "Versions", "Current", "Rex Server.app", "Contents", "MacOS", "rex"],
];
const APP_REX = "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex";

/** `$REX_BIN_DIR/rex`, then `rex` on PATH, then the Rex app's bundled CLI. */
export function findRexBinary(deps: RexHealthDeps): string | null {
  const env = deps.env ?? process.env;
  const fromDir = env["REX_BIN_DIR"] ? path.join(env["REX_BIN_DIR"], "rex") : null;
  if (fromDir && deps.exists(fromDir)) return fromDir;
  try {
    const found = deps.exec("command -v rex", { timeoutMs: 2000 }).trim();
    if (path.isAbsolute(found)) return found;
  } catch { /* not on PATH */ }
  const home = env["HOME"] ?? homedir();
  return [...BUNDLED.map((parts) => path.join(home, ...parts)), APP_REX].find((p) => deps.exists(p)) ?? null;
}

/**
 * The check `rig doctor` runs when terminal.multiplexer is rex: the Rex CLI is found, and the person's default Rex
 * server answers. Read-only: `whoami` with --autostart=false never starts a server or touches a session.
 */
export function checkRex(deps: RexHealthDeps): RexHealthCheck {
  const rex = findRexBinary(deps);
  if (!rex) {
    return { name: "rex", status: "fail", message: "Rex not found.",
      reason: "terminal.multiplexer is rex, so new seats are placed in Rex.",
      fix: "Install the Rex app, or set REX_BIN_DIR to the folder holding the rex CLI. To go back to tmux: rig config set terminal.multiplexer tmux." };
  }
  try {
    const who = JSON.parse(deps.exec(`${shellQuote(rex)} --autostart=false whoami --json`, { timeoutMs: 5000 })) as { endpoint?: string; rex_version?: string };
    if (!who.endpoint) throw new Error("whoami named no server");
    return { name: "rex", status: "pass", message: `Rex ${who.rex_version ?? "(unknown version)"}, server ${who.endpoint}` };
  } catch (err) {
    return { name: "rex", status: "fail", message: "Rex's default server isn't answering.",
      reason: `New seats are placed on your default Rex server, and it didn't answer: ${(err instanceof Error ? err.message : String(err)).split("\n")[0]}`,
      fix: "Open the Rex app, or start its server with `rex server start`, then run rig doctor again." };
  }
}
