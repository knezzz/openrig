import { describe, expect, it } from "vitest";
import { createRoutingMultiplexer } from "../src/adapters/routing-multiplexer.js";
import { multiplexerName, type SeatMultiplexer } from "../src/adapters/multiplexer.js";

/** A fake multiplexer that records each call as "<label>.<method>(<first arg>)". */
function fake(label: string, calls: string[], maps: Record<string, Map<string, unknown> | null> = {}) {
  const record = (name: string) => async (...args: unknown[]) => { calls.push(`${label}.${name}(${String(args[0] ?? "")})`); return { ok: true, by: label }; };
  const m: Record<string, unknown> = {
    sendText: record("sendText"), hasSession: record("hasSession"), createSession: record("createSession"),
    signalPid: record("signalPid"), startServer: record("startServer"), closeControlClient: record("closeControlClient"),
    swapRuntimeSwitchPanes: record("swapRuntimeSwitchPanes"),
    seatProcessLimitsNotApplied: record("seatProcessLimitsNotApplied"),
    listSessions: async () => [{ name: `${label}-s` }],
    readAllPaneProcesses: async () => (label in maps ? maps[label] : new Map([[`${label}-p`, { pid: 1 }]])),
    capturePanesContent: async (targets: string[]) => { calls.push(`${label}.capture(${targets.join(",")})`); return new Map(targets.map((t) => [t, { text: label }])); },
    deliveryGuard: undefined,
  };
  return m as unknown as SeatMultiplexer;
}

function setup(o: { setting?: "tmux" | "rex"; rexSeats?: string[]; rexAvailable?: boolean; maps?: Record<string, Map<string, unknown> | null> } = {}) {
  const calls: string[] = [];
  const tmux = fake("tmux", calls, o.maps);
  const rex = fake("rex", calls, o.maps);
  const seats = new Set(o.rexSeats ?? []);
  const mux = createRoutingMultiplexer({
    tmux, rex: () => (o.rexAvailable === false ? null : rex),
    isRexTarget: (t) => t.startsWith("block:") || seats.has(t),
    anyRex: () => seats.size > 0,
    forNewSeats: () => o.setting ?? "tmux",
  });
  return { mux, calls, tmux, rex };
}

describe("createRoutingMultiplexer", () => {
  it("sends everything to tmux while no seat is on Rex, even Rex-looking targets", async () => {
    const { mux, calls } = setup();
    await mux.sendText("block:1", "hi");
    await mux.hasSession("dev@r");
    await mux.createSession("dev@r");
    expect(calls).toEqual(["tmux.sendText(block:1)", "tmux.hasSession(dev@r)", "tmux.createSession(dev@r)"]);
  });

  it("routes each seat to the multiplexer it lives on", async () => {
    const { mux, calls } = setup({ rexSeats: ["rex@r"] });
    await mux.sendText("rex@r", "hi");
    await mux.sendText("block:9", "hi");
    await mux.sendText("tmux@r", "hi");
    await mux.swapRuntimeSwitchPanes({ nodeId: "n", stagingSession: "s", canonicalSession: "rex@r", canonicalPane: "p", stagedPane: "q" });
    await mux.seatProcessLimitsNotApplied("node-1", "rex@r");
    expect(calls).toEqual(["rex.sendText(rex@r)", "rex.sendText(block:9)", "tmux.sendText(tmux@r)",
      "rex.swapRuntimeSwitchPanes([object Object])", "rex.seatProcessLimitsNotApplied(node-1)"]);
  });

  it("puts new seats where the setting says, and answers not-ok (never throws) when Rex isn't available", async () => {
    const { mux, calls } = setup({ setting: "rex" });
    await mux.createSession("new@r");
    expect(calls).toEqual(["rex.createSession(new@r)"]);
    expect(await setup({ setting: "rex", rexAvailable: false }).mux.createSession("new@r"))
      .toMatchObject({ ok: false, message: expect.stringContaining("Rex isn't available") });
  });

  it("keeps OS and tmux-server calls on tmux", async () => {
    const { mux, calls } = setup({ rexSeats: ["rex@r"] });
    await mux.signalPid(42, "TERM");
    await mux.startServer();
    expect(calls).toEqual(["tmux.signalPid(42)", "tmux.startServer()"]);
  });

  it("merges listings, and an unreadable side makes the whole answer unknown", async () => {
    const { mux } = setup({ rexSeats: ["rex@r"] });
    expect(await mux.listSessions()).toEqual([{ name: "tmux-s" }, { name: "rex-s" }]);
    expect([...(await mux.readAllPaneProcesses())!.keys()]).toEqual(["tmux-p", "rex-p"]);
    expect(await setup({ rexSeats: ["rex@r"], maps: { rex: null } }).mux.readAllPaneProcesses()).toBeNull();
  });

  it("counts an unreadable tmux listing as empty only while no seat runs on tmux", async () => {
    const calls: string[] = [];
    const make = (anyTmux: boolean) => createRoutingMultiplexer({
      tmux: fake("tmux", calls, { tmux: null }), rex: () => fake("rex", calls), anyTmux: () => anyTmux,
      isRexTarget: () => true, anyRex: () => true, forNewSeats: () => "rex",
    });
    expect([...(await make(false).readAllPaneProcesses())!.keys()]).toEqual(["rex-p"]);
    expect(await make(true).readAllPaneProcesses()).toBeNull();
  });

  it("splits a batch capture by multiplexer and joins the answers", async () => {
    const { mux, calls } = setup({ rexSeats: ["rex@r"] });
    const got = await mux.capturePanesContent(["%1", "rex@r", "%2"]);
    expect(calls).toEqual(["tmux.capture(%1,%2)", "rex.capture(rex@r)"]);
    expect([...got!.entries()].map(([k, v]) => `${k}=${(v as { text: string }).text}`)).toEqual(["%1=tmux", "%2=tmux", "rex@r=rex"]);
  });

  it("offers a capability only Rex has, and a tmux seat answers null for it", async () => {
    const { mux, rex } = setup({ rexSeats: ["rex@r"] });
    (rex as unknown as Record<string, unknown>).stageShellSecret = async (session: string) => `/staged/${session}`;
    const stage = (mux as unknown as { stageShellSecret?: (s: string, v: string) => Promise<string | null> }).stageShellSecret;
    expect(typeof stage).toBe("function");
    expect(await stage!("rex@r", "secret")).toBe("/staged/rex@r");
    expect(await stage!("tmux@r", "secret")).toBeNull();
  });

  it("always offers Rex-only capabilities, and a tmux seat answers null without Rex being made", async () => {
    let asked = 0;
    const calls: string[] = [];
    const mux = createRoutingMultiplexer({
      tmux: fake("tmux", calls), rex: () => { asked += 1; return fake("rex", calls); }, rexMade: () => null,
      isRexTarget: () => false, anyRex: () => false, forNewSeats: () => "tmux",
    });
    expect(await mux.respawnRefusal!("tmux@r")).toBeNull();
    expect((mux as unknown as Record<string, unknown>).someAbsentHook).toBeUndefined();
    expect(asked).toBe(0);
  });

  it("gives the delivery guard to both multiplexers, and closes both", async () => {
    const { mux, calls, tmux, rex } = setup({ rexSeats: ["rex@r"] });
    const guard = { attachInputInspection: () => undefined } as unknown as NonNullable<SeatMultiplexer["deliveryGuard"]>;
    mux.deliveryGuard = guard;
    expect(tmux.deliveryGuard).toBe(guard);
    expect(rex.deliveryGuard).toBe(guard);
    expect(mux.deliveryGuard).toBe(guard);
    await mux.closeControlClient();
    expect(calls).toEqual(["tmux.closeControlClient()", "rex.closeControlClient()"]);
  });

  // Slice 5 review, finding 1: the guard keeps ONE set of input callbacks, and each multiplexer's setter attaches its
  // own. Making Rex after the guard was set must not hand tmux seats to Rex's callbacks.
  it("keeps each seat's guard callbacks on its own multiplexer, even when Rex is made after the guard", async () => {
    const calls: string[] = [];
    const attachingFake = (label: string) => {
      const m = fake(label, calls) as unknown as Record<string, unknown>;
      let held: unknown;
      Object.defineProperty(m, "deliveryGuard", {
        get: () => held,
        set: (g: { attachInputInspection: (...cbs: unknown[]) => void } | undefined) => {
          held = g;
          g?.attachInputInspection(async () => `${label}-inspect`, async () => `${label}-absent`, async () => `${label}-activity`, async () => `${label}-leave`);
        },
      });
      return m as unknown as SeatMultiplexer;
    };
    const tmux = attachingFake("tmux");
    let rex: SeatMultiplexer | null = null;
    const seats = new Set(["rex@r"]);
    const mux = createRoutingMultiplexer({
      tmux, rex: () => (rex ??= attachingFake("rex")), rexMade: () => rex,
      isRexTarget: (t) => seats.has(t), anyRex: () => true, forNewSeats: () => "tmux",
    });
    let attached: Array<(t: unknown) => Promise<unknown>> = [];
    const guard = { attachInputInspection: (...cbs: Array<(t: unknown) => Promise<unknown>>) => { attached = cbs; } };
    mux.deliveryGuard = guard as unknown as NonNullable<SeatMultiplexer["deliveryGuard"]>;
    expect(rex).toBeNull(); // setting the guard doesn't make Rex
    const tmuxSeat = { session: "tmux@r", pane: "%5" };
    const rexSeat = { session: "rex@r" };
    expect(await Promise.all(attached.map((cb) => cb(tmuxSeat)))).toEqual(["tmux-inspect", "tmux-absent", "tmux-activity", "tmux-leave"]);
    expect(await Promise.all(attached.map((cb) => cb(rexSeat)))).toEqual(["rex-inspect", "rex-absent", "rex-activity", "rex-leave"]);
    // Rex now made: tmux seats still answer from tmux.
    expect(await Promise.all(attached.map((cb) => cb(tmuxSeat)))).toEqual(["tmux-inspect", "tmux-absent", "tmux-activity", "tmux-leave"]);
    // Set again (and cleared and set): no wrapper wraps a wrapper, and dispatch still holds.
    mux.deliveryGuard = guard as unknown as NonNullable<SeatMultiplexer["deliveryGuard"]>;
    mux.deliveryGuard = undefined;
    mux.deliveryGuard = guard as unknown as NonNullable<SeatMultiplexer["deliveryGuard"]>;
    expect(await Promise.all(attached.map((cb) => cb(tmuxSeat)))).toEqual(["tmux-inspect", "tmux-absent", "tmux-activity", "tmux-leave"]);
    expect(await Promise.all(attached.map((cb) => cb(rexSeat)))).toEqual(["rex-inspect", "rex-absent", "rex-activity", "rex-leave"]);
  });

  // Final proof: seat-identity-reconciler does Object.assign(Object.create(adapter), { getPanePid }). That must stay
  // on the derived object, never overwrite tmux's own method (which then recursed through the router).
  it("leaves an override assigned to an Object.create(router) on that object, not on tmux", async () => {
    const { mux, tmux, calls } = setup({ rexSeats: ["rex@r"] });
    const original = tmux.getPanePid;
    const derived = Object.assign(Object.create(mux) as SeatMultiplexer, { getPanePid: async () => 7 });
    expect(await derived.getPanePid("%0")).toBe(7);
    expect(tmux.getPanePid).toBe(original);
    await mux.sendText("tmux@r", "hi");
    expect(calls).toEqual(["tmux.sendText(tmux@r)"]);
  });

  it("names each seat's multiplexer for messages, even while Rex is unavailable", () => {
    const { mux } = setup({ rexSeats: ["rex@r"], rexAvailable: false });
    expect(mux.multiplexerName!("rex@r")).toBe("Rex");
    expect(mux.multiplexerName!("tmux@r")).toBe("tmux");
    expect(multiplexerName({ multiplexerName: () => { throw new Error("database is locked"); } }, "rex@r")).toBe("tmux");
  });

  it("answers a Rex seat's guard questions safely while Rex is unavailable: input unknown, not absent", async () => {
    const calls: string[] = [];
    const mux = createRoutingMultiplexer({
      tmux: fake("tmux", calls), rex: () => null, isRexTarget: (t) => t === "rex@r", anyRex: () => true, forNewSeats: () => "tmux",
    });
    let attached: Array<(t: unknown) => Promise<unknown>> = [];
    mux.deliveryGuard = { attachInputInspection: (...cbs: Array<(t: unknown) => Promise<unknown>>) => { attached = cbs; } } as unknown as NonNullable<SeatMultiplexer["deliveryGuard"]>;
    expect(await Promise.all(attached.map((cb) => cb({ session: "rex@r" })))).toEqual([null, false, null, undefined]);
  });
});
