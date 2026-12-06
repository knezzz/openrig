import type { SeatMultiplexer } from "./multiplexer.js";
import type { GuardTarget, SeatDeliveryGuard } from "../domain/seat-delivery-guard.js";

export interface RoutingMultiplexerOptions {
  tmux: SeatMultiplexer;
  /** The Rex multiplexer, or null when Rex isn't usable (not chosen, not installed, server not answering). */
  rex: () => SeatMultiplexer | null;
  /** The Rex multiplexer if it was already made, without making it (hooks set later are forwarded to it). */
  rexMade?: () => SeatMultiplexer | null;
  /** True when the target (session name, node id, pane or block id) is a seat placed in Rex. */
  isRexTarget: (target: string) => boolean;
  /** True when any seat is placed in Rex; while false every call goes to tmux unchanged. */
  anyRex: () => boolean;
  /** True when any running seat is on tmux. While false, a tmux listing that can't be read (a Rex-only daemon starts
   *  no tmux server) counts as empty, so it doesn't make the merged listing unknown. Absent: always unknown. */
  anyTmux?: () => boolean;
  /** Where a new seat goes: terminal.multiplexer, read at each launch. */
  forNewSeats: () => "tmux" | "rex";
}

type Fn = (...args: unknown[]) => unknown;
type Callbacks = Parameters<SeatDeliveryGuard["attachInputInspection"]>;
/** Each guard's own attachInputInspection, taken before the router wraps it, so a second set never wraps a wrapper. */
const originalAttach = new WeakMap<SeatDeliveryGuard, SeatDeliveryGuard["attachInputInspection"]>();

/** Daemon hooks every multiplexer shares. Not the tmux server's reachability hooks (serverObserver, serverEpoch): Rex
 *  observations must never feed the tmux server's record. Not deliveryGuard: the router attaches that itself. */
export const SHARED_HOOKS: readonly string[] = ["launchEnvironment", "seatProcessLimits", "seatSliceRig", "seatInEnvironmentGuest"];
type MapResult = Map<string, unknown> | null;

/** Session-creating calls: they follow the setting, not an existing seat. */
const NEW_SEAT = new Set(["createSession", "createProbeSession"]);
/** Pure OS or tmux-server calls with no seat target: process signals and census, the tmux server, the default shell. */
const TMUX_ONLY = new Set(["startServer", "getDefaultShell", "signalPid", "standbyProcessCensus", "standbyProcessesGone", "seatProcessLimitsSet"]);
/** Whole-server listings: both multiplexers' answers, merged; unknown on either side is unknown. */
const MERGED_MAPS = new Set(["readAllSessionWindows", "readAllSessionWindowActivity", "readAllPaneProcesses"]);
/** Capabilities only Rex has. Always offered, so a caller's `?.` never depends on whether Rex was made yet; a seat on
 *  tmux answers null ("use the tmux path" / "it can respawn"). */
const REX_ONLY = new Set(["stageShellSecret", "respawnRefusal"]);

/** The seat a call is about: its first string argument, or the session named inside an object argument. */
function targetOf(name: string, args: unknown[]): string | undefined {
  const [first, second] = args;
  if (name.startsWith("seatProcessLimits") && typeof second === "string") return second; // (nodeId, paneTarget)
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
 * target is a Rex block or a seat with a Rex record; everything else, and everything while no seat is on Rex, goes to
 * tmux exactly as before.
 */
export function createRoutingMultiplexer(opts: RoutingMultiplexerOptions): SeatMultiplexer {
  // The delivery guard keeps ONE set of input callbacks. Each multiplexer's setter attaches its own; the router
  // records them and attaches a set that asks the seat's own multiplexer, so making Rex never takes over tmux seats.
  let guard: SeatDeliveryGuard | undefined;
  let attachGuard: SeatDeliveryGuard["attachInputInspection"] | undefined;
  let registering: "tmux" | "rex" | null = null;
  const callbacks: { tmux?: Callbacks; rex?: Callbacks } = {};
  let rexGuarded: SeatMultiplexer | null = null;
  const withGuard = (rex: SeatMultiplexer | null): SeatMultiplexer | null => {
    if (rex && guard && rex !== rexGuarded) {
      rexGuarded = rex;
      registering = "rex";
      try { (rex as { deliveryGuard?: SeatDeliveryGuard }).deliveryGuard = guard; } finally { registering = null; }
    }
    return rex;
  };
  const rexNow = () => withGuard(opts.rex());

  const rexOrRefuse = (why: string): SeatMultiplexer => {
    const rex = rexNow();
    if (!rex) throw new Error(`${why}, but Rex isn't available: run rig doctor.`);
    return rex;
  };
  const onRex = (target: string | undefined) => target !== undefined && opts.anyRex() && opts.isRexTarget(target);
  const pick = (name: string, args: unknown[]): SeatMultiplexer => {
    if (NEW_SEAT.has(name)) return opts.forNewSeats() === "rex" ? rexOrRefuse("terminal.multiplexer is rex") : opts.tmux;
    if (TMUX_ONLY.has(name)) return opts.tmux;
    const target = targetOf(name, args);
    return onRex(target) ? rexOrRefuse(`${target} is a Rex seat`) : opts.tmux;
  };
  const rexIfAny = (): SeatMultiplexer | null => (opts.anyRex() ? rexNow() : null);

  /** One guard callback: the seat's own multiplexer answers; a Rex seat with Rex unavailable gets the safe answer
   *  (input unknown, not absent, no activity), which holds delivery rather than typing into it. */
  const dispatch = (i: number, fallback: unknown) => async (target: GuardTarget, ...rest: unknown[]) => {
    const side = onRex(target.pane ?? target.session) || onRex(target.session) ? "rex" : "tmux";
    if (side === "rex") rexNow();
    const fn = callbacks[side]?.[i] as Fn | undefined;
    return fn ? fn(target, ...rest) : fallback;
  };

  const special: Record<string, Fn> = {
    // Answered from the seat record, without making Rex: a message about a Rex seat whose server is down names Rex.
    multiplexerName: (target: unknown) => (typeof target === "string" && onRex(target) ? "Rex" : "tmux"),
    async createSession(...args: unknown[]) {
      // The contract answers {ok:false}, never throws, for a session that can't be made.
      if (opts.forNewSeats() === "rex" && !rexNow()) {
        return { ok: false, code: "unknown", message: "terminal.multiplexer is rex, but Rex isn't available: run rig doctor, or set it back to tmux." };
      }
      const mux = pick("createSession", args) as unknown as Record<string, Fn>;
      return mux["createSession"]!.apply(mux, args);
    },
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
      const rexTargets = rex ? all.filter((t) => opts.isRexTarget(t)) : [];
      if (rexTargets.length === 0) return (opts.tmux.capturePanesContent as Fn)(all, ...rest);
      const onTmux = all.filter((t) => !rexTargets.includes(t));
      const [a, b] = await Promise.all([
        onTmux.length ? (opts.tmux.capturePanesContent as Fn)(onTmux, ...rest) as Promise<MapResult> : new Map(),
        (rex!.capturePanesContent as Fn)(rexTargets, ...rest) as Promise<MapResult>,
      ]);
      return a && b ? new Map([...a, ...b]) : null;
    },
  };
  for (const name of MERGED_MAPS) {
    special[name] = async (...args: unknown[]) => {
      const rex = rexIfAny();
      const read = await ((opts.tmux as unknown as Record<string, Fn>)[name]!)(...args) as MapResult;
      if (!rex) return read;
      const a = read ?? (opts.anyTmux && !opts.anyTmux() ? new Map() : null);
      const b = await ((rex as unknown as Record<string, Fn>)[name]!)(...args) as MapResult;
      return a && b ? new Map([...a, ...b]) : null;
    };
  }

  const proxy: object = new Proxy(opts.tmux as object, {
    get(_target, name) {
      if (typeof name !== "string") return undefined;
      if (name === "deliveryGuard") return guard ?? opts.tmux.deliveryGuard;
      if (special[name]) return special[name];
      const own = (opts.tmux as unknown as Record<string, unknown>)[name];
      if (typeof own !== "function" && !REX_ONLY.has(name)) return own; // the daemon's optional hooks (launchEnvironment, …)
      return (...args: unknown[]) => {
        const mux = pick(name, args) as unknown as Record<string, Fn | undefined>;
        const fn = mux[name];
        return fn ? fn.apply(mux, args) : null;
      };
    },
    set(_target, name, value, receiver) {
      // An object made with Object.create(router) owns what is assigned to it; only the router itself writes through.
      if (receiver !== proxy) return Reflect.defineProperty(receiver as object, name, { value, writable: true, enumerable: true, configurable: true });
      if (name === "deliveryGuard") {
        guard = value as SeatDeliveryGuard | undefined;
        callbacks.tmux = callbacks.rex = undefined;
        rexGuarded = null;
        if (guard) {
          if (!originalAttach.has(guard)) originalAttach.set(guard, guard.attachInputInspection.bind(guard));
          const own = originalAttach.get(guard)!;
          attachGuard = own;
          // Setters attach synchronously: record what each multiplexer attaches instead of letting the last one win.
          guard.attachInputInspection = (...cbs: Callbacks) => {
            if (registering) callbacks[registering] = cbs;
            else own(...cbs);
          };
        }
        registering = "tmux";
        try { (opts.tmux as { deliveryGuard?: SeatDeliveryGuard }).deliveryGuard = guard; } finally { registering = null; }
        withGuard((opts.rexMade ?? opts.rex)());
        if (guard) {
          attachGuard!(dispatch(0, null) as Callbacks[0], dispatch(1, false) as Callbacks[1],
            dispatch(2, null) as Callbacks[2], dispatch(3, undefined) as Callbacks[3]);
        }
        return true;
      }
      (opts.tmux as unknown as Record<string | symbol, unknown>)[name] = value;
      // Shared hooks reach Rex too; a Rex multiplexer made later copies them from tmux (rex-resolver.ts).
      const rex = typeof name === "string" && SHARED_HOOKS.includes(name) ? (opts.rexMade ?? opts.rex)() : null;
      if (rex) (rex as unknown as Record<string, unknown>)[name as string] = value;
      return true;
    },
  });
  return proxy as SeatMultiplexer;
}
