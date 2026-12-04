import { describe, expect, it } from "vitest";
import { createRexResolver } from "../src/adapters/rex-resolver.js";
import { MemoryRexSeatStore } from "../src/adapters/rex-seat-store.js";
import type { SeatMultiplexer } from "../src/adapters/multiplexer.js";

function setup(servers: Array<string | null>) {
  let t = 0;
  const asked: number[] = [];
  const made: string[] = [];
  const hooksFrom = { deliveryGuard: "guard", launchEnvironment: "env", serverObserver: "tmux-only", serverEpoch: "tmux-only" } as unknown as SeatMultiplexer;
  const resolver = createRexResolver({
    store: new MemoryRexSeatStore(), hooksFrom, now: () => t,
    defaultServer: () => { asked.push(t); return servers.shift() ?? null; },
    make: (server) => { made.push(server); return { server } as unknown as SeatMultiplexer; },
  });
  return { resolver, asked, made, advance: (ms: number) => { t += ms; } };
}

describe("createRexResolver", () => {
  it("asks for the default server only when first needed, then keeps the one it made", () => {
    const { resolver, asked, made } = setup(["unix:///rex.sock"]);
    expect(asked).toEqual([]);
    expect(resolver.made()).toBeNull();
    const rex = resolver.get();
    expect(rex).toMatchObject({ server: "unix:///rex.sock" });
    expect(resolver.get()).toBe(rex);
    expect(resolver.made()).toBe(rex);
    expect(asked).toEqual([0]);
    expect(made).toEqual(["unix:///rex.sock"]);
  });

  it("after a miss asks again only once 30 s have passed", () => {
    const { resolver, asked, advance } = setup([null, "unix:///rex.sock"]);
    expect(resolver.get()).toBeNull();
    advance(29_999);
    expect(resolver.get()).toBeNull();
    advance(1);
    expect(resolver.get()).toMatchObject({ server: "unix:///rex.sock" });
    expect(asked).toEqual([0, 30_000]);
  });

  it("copies the shared hooks, never the tmux server's reachability hooks nor the guard (the router attaches it)", () => {
    const rex = setup(["unix:///rex.sock"]).resolver.get() as unknown as Record<string, unknown>;
    expect(rex).toMatchObject({ launchEnvironment: "env" });
    expect(rex.deliveryGuard).toBeUndefined();
    expect(rex.serverObserver).toBeUndefined();
    expect(rex.serverEpoch).toBeUndefined();
  });
});

describe("rexDefaultServer", () => {
  it("uses OPENRIG_REX_SERVER when set, without asking Rex", async () => {
    const { rexDefaultServer } = await import("../src/adapters/rex-resolver.js");
    expect(rexDefaultServer({ OPENRIG_REX_SERVER: " unix:///tmp/proof/rex.sock " })).toBe("unix:///tmp/proof/rex.sock");
  });
});

describe("createRexResolver with recorded seats", () => {
  it("names the server the seats were created on first, so they are reached there even when whoami fails (R3)", () => {
    const made: string[] = [];
    const resolver = createRexResolver({
      store: new MemoryRexSeatStore(), hooksFrom: {} as SeatMultiplexer,
      recordedServer: () => "unix:///seats.sock", defaultServer: () => null,
      make: (server) => { made.push(server); return { server } as unknown as SeatMultiplexer; },
    });
    expect(resolver.get()).toMatchObject({ server: "unix:///seats.sock" });
    expect(made).toEqual(["unix:///seats.sock"]);
  });
});
