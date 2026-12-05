import type { TmuxAdapter } from "./tmux.js";

/**
 * What OpenRig needs from the terminal multiplexer that hosts its seats (tmux today, Rex next).
 * docs/rex-transport/contract.md tags each TmuxAdapter member; this is every member except the tmux-only ones,
 * so code typed against it runs on any multiplexer, and code typed against TmuxAdapter is tmux-specific.
 *
 * shortcut: derived from TmuxAdapter, so signatures and names stay tmux-shaped (panes, TmuxResult); replace with an
 * explicit interface when RexMultiplexer (slice 4) needs a shape tmux doesn't have.
 */
export type SeatMultiplexer = Omit<TmuxAdapter, TmuxOnlyMember> & {
  /** Why this seat's pane can't be respawned in place, or null when it can. Asked before a restart, handover or
   *  takeover stops anything; only Rex answers (tmux always respawns), so absent means "it can". */
  respawnRefusal?(target: string): Promise<string | null>;
  /** The multiplexer that holds this seat, for messages; absent means tmux. */
  multiplexerName?(target: string): "tmux" | "Rex";
};

/** The multiplexer a message about this seat should name: "Rex" for a Rex seat, else "tmux". Never throws: it is built
 *  inside catch blocks, where the seat-store read it needs may be what just failed. */
export function multiplexerName(mux: Partial<Pick<SeatMultiplexer, "multiplexerName">>, target: string): "tmux" | "Rex" {
  try { return mux.multiplexerName?.(target) ?? "tmux"; } catch { return "tmux"; }
}

/**
 * Members that stay inside the tmux adapter: server and session options, tmux clients, test seams, unused surface.
 * Window pins, copy mode and closeControlClient stay in the seam: the transport already treats a null/false answer
 * as "nothing to do", which is what another multiplexer gives.
 */
export type TmuxOnlyMember = MemberOf<
  | "setServerOption"
  | "showServerOption"
  | "getSessionOption"
  | "listClients"
  | "listSessionClientTerminals"
  | "switchClient"
  | "operation"
  // Takes raw tmux pane or window ids (%N, @N); only the terminal broker asks, and optionally.
  | "probeTarget"
  // Test seams of the tmux adapter; nothing outside tmux.ts reads them.
  | "procRead"
  | "resolveExecutable"
  | "dirExists"
  | "scopeStartSleep"
>;

/** Fails to compile if a name above is not a TmuxAdapter member (Omit alone would ignore a typo). */
type MemberOf<K extends keyof TmuxAdapter> = K;
