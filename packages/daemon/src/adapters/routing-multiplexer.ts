import type { SeatMultiplexer } from "./multiplexer.js";

export interface RoutingMultiplexerOptions {
  tmux: SeatMultiplexer;
  /** The Rex multiplexer, or null when Rex isn't usable (not chosen, not installed, server not answering). */
  rex: () => SeatMultiplexer | null;
  /** The Rex multiplexer if it was already made, without making it (hooks set later are forwarded to it). */
  rexMade?: () => SeatMultiplexer | null;
  /** True when the target (session name or pane/block id) is a seat placed in Rex. */
  isRexTarget: (target: string) => boolean;
  /** True when any seat is placed in Rex; while false every call goes to tmux unchanged. */
  anyRex: () => boolean;
  /** Where a new seat goes: terminal.multiplexer, read at each launch. */
  forNewSeats: () => "tmux" | "rex";
}

type Fn = (...args: unknown[]) => unknown;

/** Daemon hooks every multiplexer shares. The tmux server's own reachability hooks (serverObserver, serverEpoch) are
 *  not among them: Rex observations must never feed the tmux server's record. */
export const SHARED_HOOKS: readonly string[] = ["deliveryGuard", "launchEnvironment", "seatProcessLimits", "seatSliceRig", "seatInEnvironmentGuest"];
type MapResult = Map<string, unknown> | null;

/** Session- or seat-creating calls: they follow the setting, not an existing seat. */
const NEW_SEAT = new Set(["createSession", "createProbeSession"]);
/** Pure OS or tmux-server calls with no seat target: process signals and census, the tmux server, the default shell. */
const TMUX_ONLY = new Set(["startServer", "getDefaultShell", "signalPid", "standbyProcessCensus", "standbyProcessesGone", "seatProcessLimitsSet"]);
/** Whole-server listings: both multiplexers' answers, merged; unknown on either side is unknown. */
const MERGED_MAPS = new Set(["readAllSessionWindows", "readAllSessionWindowActivity", "readAllPaneProcesses"]);

/** The seat a call is about: its first string argument, or the session named inside an object argument. */
function targetOf(name: string, args: unknown[]): string | undefined {
  const [first, second] = args;
  if (name.startsWith("seatProcessLimits")) return typeof second === "string" ? second : undefined; // (nodeId, paneTarget)
  if (typeof first === "string") return first;
  if (first && typeof first === "object") {
    const o = first as { canonicalSession?: unknown; stagingSession?: unknown; session?: unknown };
    const s = o.canonicalSession ?? o.stagingSession ?? o.session;
    return typeof s === "string" ? s : undefined;
  }
  return undefined;
}

/**
 * One SeatMultiplexer over tmux and Rex, so the daemon's callers keep a single adapter. A seat is on Rex when its
 * target is a Rex block or a session with a Rex record; everything else, and everything while no seat is on Rex,
 * goes to tmux exactly as before.
 */
export function createRoutingMultiplexer(opts: RoutingMultiplexerOptions): SeatMultiplexer {
  const rexOrRefuse = (why: string): SeatMultiplexer => {
    const rex = opts.rex();
    if (!rex) throw new Error(`${why}, but Rex isn't available: run rig doctor.`);
    return rex;
  };
  const pick = (name: string, args: unknown[]): SeatMultiplexer => {
    if (name === "seatProcessLimitsRecoveryPlan") return (opts.forNewSeats() === "rex" && opts.rex()) || opts.tmux; // a gate, not a launch
    if (NEW_SEAT.has(name)) return opts.forNewSeats() === "rex" ? rexOrRefuse("terminal.multiplexer is rex") : opts.tmux;
    if (!opts.anyRex() || TMUX_ONLY.has(name)) return opts.tmux;
    const target = targetOf(name, args);
    return target !== undefined && opts.isRexTarget(target) ? rexOrRefuse(`${target} is a Rex seat`) : opts.tmux;
  };
  const rexIfAny = (): SeatMultiplexer | null => (opts.anyRex() ? opts.rex() : null);

  const special: Record<string, Fn> = {
    async listSessions() {
      const rex = rexIfAny();
      const tmux = await (opts.tmux.listSessions as Fn)() as unknown[];
      return rex ? [...tmux, ...await (rex.listSessions as Fn)() as unknown[]] : tmux;
    },
    async closeControlClient() {
      await (opts.tmux.closeControlClient as Fn)();
      const rex = rexIfAny();
      if (rex) await (rex.closeControlClient as Fn)();
    },
    async capturePanesContent(targets: unknown, ...rest: unknown[]) {
      const all = targets as string[];
      const rex = rexIfAny();
      const onRex = rex ? all.filter((t) => opts.isRexTarget(t)) : [];
      if (onRex.length === 0) return (opts.tmux.capturePanesContent as Fn)(all, ...rest);
      const onTmux = all.filter((t) => !onRex.includes(t));
      const [a, b] = await Promise.all([
        onTmux.length ? (opts.tmux.capturePanesContent as Fn)(onTmux, ...rest) as Promise<MapResult> : new Map(),
        (rex!.capturePanesContent as Fn)(onRex, ...rest) as Promise<MapResult>,
      ]);
      return a && b ? new Map([...a, ...b]) : null;
    },
  };
  for (const name of MERGED_MAPS) {
    special[name] = async (...args: unknown[]) => {
      const rex = rexIfAny();
      const a = await ((opts.tmux as unknown as Record<string, Fn>)[name]!)(...args) as MapResult;
      if (!rex) return a;
      const b = await ((rex as unknown as Record<string, Fn>)[name]!)(...args) as MapResult;
      return a && b ? new Map([...a, ...b]) : null;
    };
  }

  return new Proxy(opts.tmux as object, {
    get(_target, name) {
      if (typeof name !== "string") return undefined;
      if (name === "deliveryGuard") return opts.tmux.deliveryGuard;
      if (special[name]) return special[name];
      const own = (opts.tmux as unknown as Record<string, unknown>)[name];
      // A capability only Rex has (stageShellSecret) is still offered; a seat on tmux answers null for it, which
      // callers read as "use the tmux path".
      // Only a Rex multiplexer already made is asked: reading an absent hook must not make tmux-only daemons call rex.
      const rexOnly = own === undefined && typeof ((opts.rexMade ?? opts.rex)() as unknown as Record<string, unknown> | null)?.[name] === "function";
      if (typeof own !== "function" && !rexOnly) return own; // the daemon's optional hooks (launchEnvironment, …)
      return (...args: unknown[]) => {
        const mux = pick(name, args) as unknown as Record<string, Fn | undefined>;
        const fn = mux[name];
        return fn ? fn.apply(mux, args) : null;
      };
    },
    set(_target, name, value) {
      (opts.tmux as unknown as Record<string | symbol, unknown>)[name] = value;
      // Shared hooks reach Rex too; a Rex multiplexer made later copies them from tmux (rex-resolver.ts).
      const rex = typeof name === "string" && SHARED_HOOKS.includes(name) ? (opts.rexMade ?? opts.rex)() : null;
      if (rex) (rex as unknown as Record<string, unknown>)[name as string] = value;
      return true;
    },
  }) as SeatMultiplexer;
}
