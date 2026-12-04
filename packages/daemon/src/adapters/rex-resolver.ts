import { execFileSync } from "node:child_process";
import { resolveRexBinary } from "../domain/terminal/rex-transport.js";
import { RexMultiplexer } from "./rex-multiplexer.js";
import type { RexSeatStore } from "./rex-seat-store.js";
import type { SeatMultiplexer } from "./multiplexer.js";
import { SHARED_HOOKS } from "./routing-multiplexer.js";

export interface RexResolverOptions {
  store: RexSeatStore;
  /** Hooks are copied from here onto the Rex multiplexer when it is made. */
  hooksFrom: SeatMultiplexer;
  /** The person's default Rex server's address, or null when Rex isn't installed or the server doesn't answer. */
  defaultServer?: () => string | null;
  /** The server existing Rex seats were created on: they are reached there even when `rex whoami` can't answer. */
  recordedServer?: () => string | null;
  make?: (server: string) => SeatMultiplexer;
  now?: () => number;
}

/** The Rex server for seats: OPENRIG_REX_SERVER when set (a test or proof server), otherwise the person's default
 *  server, named by `rex --autostart=false whoami --json` without starting one or touching a session. */
export function rexDefaultServer(env: NodeJS.ProcessEnv = process.env): string | null {
  const pinned = env["OPENRIG_REX_SERVER"]?.trim();
  if (pinned) return pinned;
  const rex = resolveRexBinary(env);
  if (!rex) return null;
  try {
    const who = JSON.parse(execFileSync(rex, ["--autostart=false", "whoami", "--json"], { encoding: "utf8", timeout: 5000 })) as { endpoint?: string };
    return who.endpoint ?? null;
  } catch {
    return null;
  }
}

const RETRY_MS = 30_000;

/**
 * The Rex multiplexer on the person's default server, named once it answers (R3), or null. Asked lazily and cached;
 * after a miss it asks again at most every 30 s, so a Rex server started after the daemon is picked up.
 */
export function createRexResolver(opts: RexResolverOptions): { get: () => SeatMultiplexer | null; made: () => SeatMultiplexer | null } {
  const now = opts.now ?? Date.now;
  const defaultServer = opts.defaultServer ?? (() => rexDefaultServer());
  const make = opts.make ?? ((server: string) => new RexMultiplexer({ server, store: opts.store }) as SeatMultiplexer);
  let rex: SeatMultiplexer | null = null;
  let missedAt = -Infinity;
  const get = (): SeatMultiplexer | null => {
    if (rex || now() - missedAt < RETRY_MS) return rex;
    // shortcut: one Rex server per daemon (the recorded one wins); seats on two servers need one multiplexer each.
    const server = opts.recordedServer?.() ?? defaultServer();
    if (!server) { missedAt = now(); return null; }
    rex = make(server);
    for (const hook of SHARED_HOOKS) { // deliveryGuard is not among them: the router attaches it (one set of callbacks)
      const value = (opts.hooksFrom as unknown as Record<string, unknown>)[hook];
      if (value !== undefined) (rex as unknown as Record<string, unknown>)[hook] = value;
    }
    return rex;
  };
  return { get, made: () => rex };
}
