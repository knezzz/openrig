// RexMultiplexer against a real Rex server of its own: its own socket, state dir and empty init.lua, --autostart=false
// and -S on every call, stopped through the API afterwards. Never the person's Rex server. Skipped without Rex.
import fs from "node:fs";
import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { RexMultiplexer, rexKey } from "../src/adapters/rex-multiplexer.js";
import { MemoryRexSeatStore } from "../src/adapters/rex-seat-store.js";
import { createRexCliTransport } from "../src/domain/terminal/rex-transport.js";

const REX = process.env.REX_TEST_BIN ?? "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex";
const hasRex = fs.existsSync(REX);

interface TestServer { dir: string; socket: string; stop(): Promise<void>; restart(): Promise<void> }

const rexApi = (socket: string, method: string, params: unknown = {}) =>
  execFileSync(REX, ["--autostart=false", "-S", socket, "api", "call", method, "-"], { input: JSON.stringify(params), encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });

async function startServer(restore: boolean): Promise<TestServer> {
  // A short path: unix socket paths are limited to about 100 bytes.
  const dir = fs.mkdtempSync(`/tmp/rexmux-${process.pid}-`);
  fs.writeFileSync(`${dir}/empty-init.lua`, "");
  const socket = `unix://${dir}/rex.sock`;
  const run = async () => {
    fs.rmSync(`${dir}/rex.sock`, { force: true });
    const child = spawn(REX, ["server", "run", "--listen", socket, "--state-dir", `${dir}/state`, `--restore=${restore}`,
      "--config", `${dir}/empty-init.lua`], { stdio: ["ignore", "ignore", fs.openSync(`${dir}/server.log`, "a")], detached: true });
    child.unref();
    for (let i = 0; i < 100 && !fs.existsSync(`${dir}/rex.sock`); i++) await new Promise(r => setTimeout(r, 50));
    if (!fs.existsSync(`${dir}/rex.sock`)) throw new Error("the test Rex server did not start");
    return child;
  };
  let child = await run();
  const stop = async () => {
    try { rexApi(socket, "server.stop"); } catch { /* already stopped */ }
    for (let i = 0; i < 100 && child.exitCode === null && child.signalCode === null; i++) {
      try { process.kill(child.pid!, 0); } catch { break; }
      await new Promise(r => setTimeout(r, 50));
    }
  };
  return { dir, socket, stop, restart: async () => { await stop(); child = await run(); } };
}

const until = async <T>(read: () => Promise<T>, ok: (value: T) => boolean, ms = 8000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (ok(value) || Date.now() > end) return value;
    await new Promise(r => setTimeout(r, 100));
  }
};

/** Every file under `dir` that contains `needle`, read as bytes. */
function filesContaining(dir: string, needle: string): string[] {
  const hits: string[] = [];
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = `${entry.parentPath}/${entry.name}`;
    if (fs.readFileSync(file).includes(Buffer.from(needle))) hits.push(file);
  }
  return hits;
}

const name = () => `seat-${randomUUID().slice(0, 8)}@rig`;

describe("rexKey: tmux key names to Rex input", () => {
  it("maps the names callers send, C-m to enter, and leaves other words literal", () => {
    expect(rexKey("Enter")).toEqual({ event: { key: "enter", action: "press" } });
    expect(rexKey("C-m")).toEqual({ event: { key: "enter", action: "press" } });
    expect(rexKey("C-c")).toEqual({ event: { key: "key_c", action: "press", mods: "ctrl", unshifted_codepoint: 99 } });
    expect(rexKey("Up")).toEqual({ event: { key: "arrow_up", action: "press" } });
    expect(rexKey("PgDn")).toEqual({ event: { key: "page_down", action: "press" } });
    expect(rexKey("BTab")).toEqual({ event: { key: "tab", action: "press", mods: "shift" } });
    expect(rexKey("M-x")).toEqual({ text: "\x1bx" });
    expect(rexKey("y")).toEqual({ text: "y" });
    expect(rexKey("")).toBeNull();
  });
});

describe("RexMultiplexer: refusals that need no server", () => {
  it("refuses to work without a named server (R3)", () => {
    expect(() => new RexMultiplexer({ server: "", store: new MemoryRexSeatStore() })).toThrow(/socket/);
    expect(() => new RexMultiplexer({ server: "  ", store: new MemoryRexSeatStore() })).toThrow(/socket/);
  });

  it("stages a shell secret as a one-shot 0600 file in OpenRig's staging dir", async () => {
    const mux = new RexMultiplexer({ server: "unix:///nonexistent/rex.sock", store: new MemoryRexSeatStore(), binary: REX });
    const path = await mux.stageShellSecret("seat@rig", "oag_test");
    try {
      expect(fs.statSync(path).mode & 0o777).toBe(0o600);
      expect(fs.readFileSync(path, "utf8")).toBe("oag_test");
    } finally { fs.rmSync(path, { force: true }); }
  });

  it("refuses a limited seat's fresh launch, and a recovery goes on with the warning", async () => {
    const mux = new RexMultiplexer({ server: "unix:///nonexistent/rex.sock", store: new MemoryRexSeatStore(), binary: REX });
    mux.seatProcessLimits = () => ({ tasksMax: 64 });
    const fresh = await mux.createSession("limited@rig", undefined, { OPENRIG_NODE_ID: "n1" });
    expect(fresh).toMatchObject({ ok: false, code: "process_limits_unsupported" });
    expect(await mux.readSeatProcessLimits("limited@rig", { tasksMax: 64 })).toMatchObject({ state: "unsupported" });
  });
});

describe.skipIf(!hasRex)("RexMultiplexer on an isolated Rex server", () => {
  let server: TestServer;
  let store: MemoryRexSeatStore;
  let mux: RexMultiplexer;
  const made: string[] = [];

  beforeAll(async () => { server = await startServer(false); });
  afterAll(async () => { await server.stop(); fs.rmSync(server.dir, { recursive: true, force: true }); });
  afterEach(async () => { for (const s of made.splice(0)) await mux.killSession(s); });

  const fresh = () => {
    store = new MemoryRexSeatStore();
    mux = new RexMultiplexer({ server: server.socket, store, binary: REX });
    return mux;
  };
  const create = async (env: Record<string, string> = {}) => {
    const seat = name();
    const result = await mux.createSession(seat, server.dir, { OPENRIG_NODE_ID: `node-${seat}`, ...env });
    expect(result).toEqual({ ok: true });
    made.push(seat);
    return seat;
  };

  it("closes its own private probe under the delivery guard, which has no input lane for a probe", async () => {
    fresh();
    mux.deliveryGuard = { maybeTarget: () => false, attachInputInspection: () => {}, input: () => { throw new Error("not a seat"); } } as never;
    const probe = name();
    expect(await mux.createProbeSession(probe, server.dir)).toEqual({ ok: true });
    expect(await mux.killSession(probe)).toEqual({ ok: true });
    expect(await mux.probeSession(probe)).toMatchObject({ state: "absent" });
  });

  it("closes a recorded seat whose last block was closed by hand: Rex keeps the empty session", async () => {
    fresh();
    const seat = await create();
    const record = store.get(seat)!;
    const target = { nodeId: `node-${seat}`, session: seat, occupant: "g1", pane: record.blockId };
    mux.deliveryGuard = { maybeTarget: () => target, target: () => target, attachInputInspection: () => {}, ownsLifecycle: () => false,
      needsInputCheck: () => false, checkInput: () => {}, input: (_: string, write: () => unknown) => write() } as never;
    execFileSync(REX, ["--autostart=false", "-S", server.socket, "block", "close", record.blockId], { stdio: "pipe" });
    expect(await mux.listPanes(seat)).toEqual([]);
    expect(await mux.killSession(seat)).toEqual({ ok: true });
    expect(await mux.probeSession(seat)).toMatchObject({ state: "absent" });
  });

  it("creates a seat, records its identity, and probes present; an unknown name is absent", async () => {
    fresh();
    const seat = await create();
    const record = store.get(seat)!;
    expect(record.sessionId).toMatch(/^session:/);
    expect(record.blockId).toMatch(/^block:/);
    expect(record.rootPid).toBeGreaterThan(1);
    expect(record.env["OPENRIG_NODE_ID"]).toBe(`node-${seat}`);
    expect(await mux.probeSession(seat)).toEqual({ state: "present" });
    expect(await mux.hasSession(seat)).toBe(true);
    expect((await mux.listPanes(seat)).map(p => p.id)).toEqual([record.blockId]);
    expect(await mux.probeSession("nobody@rig")).toMatchObject({ state: "absent" });
    await expect(mux.listPanes("nobody@rig")).rejects.toThrow();
    expect(await mux.createSession(seat)).toMatchObject({ ok: false, code: "duplicate_session" });
  });

  it("a live seat stays present when the daemon's time zone or locale changes (R2 start time)", async () => {
    fresh();
    const seat = await create();
    const saved = { TZ: process.env.TZ, LC_ALL: process.env.LC_ALL };
    try {
      process.env.TZ = "Asia/Tokyo";
      process.env.LC_ALL = "de_DE.UTF-8";
      expect(await mux.probeSession(seat)).toEqual({ state: "present" });
      expect(await mux.getPanePid(seat)).toBe(store.get(seat)!.rootPid);
      // The whole-server listing has the seat under its block, and not the foreign session on the same server.
      const all = await mux.readAllPaneProcesses();
      expect([...all!.keys()]).toEqual([store.get(seat)!.blockId]);
      expect(all!.get(store.get(seat)!.blockId)).toMatchObject({ pid: store.get(seat)!.rootPid, dead: false });
    } finally {
      for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    }
  });

  it("a start time that can't be read is unknown, never 'replaced'", async () => {
    let unreadable = false;
    const real = (await import("../src/adapters/rex-multiplexer.js")).processStartTime;
    store = new MemoryRexSeatStore();
    mux = new RexMultiplexer({ server: server.socket, store, binary: REX, processStart: pid => unreadable ? Promise.resolve(null) : real(pid) });
    const seat = await create();
    unreadable = true;
    await expect(mux.probeSession(seat)).rejects.toThrow(/start time/);
    const sent = await mux.sendText(seat, "x");
    expect(sent).toMatchObject({ ok: false });
    expect(sent).not.toMatchObject({ code: "replaced_after_restore" });
  });

  it("captures a young seat (fewer rows than asked for) with one format read, not one per tail size", async () => {
    const calls: string[] = [];
    const real = createRexCliTransport({ env: { ...process.env, REX_SERVER: server.socket }, binary: () => REX });
    store = new MemoryRexSeatStore();
    mux = new RexMultiplexer({ server: server.socket, store, binary: REX,
      transport: { probe: () => real.probe(), request: (method, params) => { calls.push(method); return real.request(method, params); } } });
    const seat = await create();
    calls.length = 0;
    expect(await mux.capturePaneContent(seat, 200)).not.toBeNull();
    expect(calls.filter(m => m.endsWith(".format"))).toHaveLength(1);
  });

  it("finds a seat named in tmux target form, as the discovery scanner names it", async () => {
    fresh();
    const seat = await create();
    expect(await mux.listWindows(`=${seat}`)).toHaveLength(1);
    expect(await mux.listPanes(`=${seat}:0`)).toHaveLength(1);
  });

  it("lists only OpenRig's own seats, never another session on the server, even one with a seat's label", async () => {
    fresh();
    const seat = await create();
    const foreign = JSON.parse(rexApi(server.socket, "session.create", { label: seat })) as { session_id: string };
    const other = JSON.parse(rexApi(server.socket, "session.create", { label: "persons-own" })) as { session_id: string };
    try {
      expect((await mux.listSessions()).map(s => s.name)).toEqual([seat]);
    } finally {
      for (const id of [foreign.session_id, other.session_id]) rexApi(server.socket, "session.destroy", { session_id: id });
    }
  });

  it("types text and Enter into the seat's shell, and captures the result", async () => {
    fresh();
    const seat = await create();
    await until(() => mux.getPaneCommand(seat), command => command !== null && command !== "sh");
    expect(await mux.sendText(seat, "echo marker-$((40+2))")).toEqual({ ok: true });
    expect(await mux.sendKeys(seat, ["Enter"])).toEqual({ ok: true });
    const text = await until(() => mux.capturePaneContent(seat), out => out?.includes("marker-42") ?? false);
    expect(text).toContain("marker-42");
    expect(await mux.capturePaneScreen(seat)).toContain("marker-42");
    // Blank cells a program skips with cursor-forward read back as spaces, as tmux gives them.
    expect(await mux.sendText(seat, "printf 'gap\\033[3Cend\\n'")).toEqual({ ok: true });
    expect(await mux.sendKeys(seat, ["Enter"])).toEqual({ ok: true });
    expect(await until(() => mux.capturePaneScreen(seat), out => out?.includes("gap   end") ?? false)).toContain("gap   end");
    const snapshot = await mux.captureComposerSnapshot(seat);
    expect(snapshot).toMatchObject({ inMode: false, cursor: { width: 80, height: 24 } });
    expect(snapshot!.screen.split("\n")).toHaveLength(25);
    const captures = await mux.capturePanesContent([seat, "nobody@rig"]);
    expect(captures!.get(seat)!.text).toContain("marker-42");
    expect(captures!.get("nobody@rig")).toMatchObject({ text: null, missing: true });
  });

  it("kills the seat by its recorded ID; it is then absent and its record is gone", async () => {
    fresh();
    const seat = await create();
    const { sessionId } = store.get(seat)!;
    expect(await mux.killSession(seat)).toEqual({ ok: true });
    made.splice(made.indexOf(seat), 1);
    expect(store.get(seat)).toBeUndefined();
    expect(await mux.probeSession(seat)).toMatchObject({ state: "absent" });
    expect(() => rexApi(server.socket, "session.view", { session_id: sessionId })).toThrow();
  });

  it("refuses to write to a block whose program exited, and reads it as dead", async () => {
    fresh();
    const seat = await create();
    await until(() => mux.getPaneCommand(seat), command => command !== null && command !== "sh");
    await mux.sendText(seat, "exit");
    await mux.sendKeys(seat, ["Enter"]);
    expect(await until(() => mux.isPaneDead(seat), dead => dead)).toBe(true);
    expect(await mux.sendText(seat, "echo hi")).toMatchObject({ ok: false, code: "pane_dead" });
    expect(await mux.getPanePid(seat)).toBeNull();
    expect((await mux.readAllPaneProcesses())!.get(store.get(seat)!.blockId)).toMatchObject({ pid: null, dead: true });
  });

  it("stores non-secret env and refuses secrets (R1)", async () => {
    fresh();
    const seat = await create();
    await mux.setSessionEnv(seat, "OPENRIG_RUNTIME", "claude-code");
    expect(await mux.getSessionEnv(seat, "OPENRIG_RUNTIME")).toBe("claude-code");
    await expect(mux.setSessionEnv(seat, "OPENRIG_ACTIVITY_HOOK_TOKEN", "x")).rejects.toThrow(/secret/);
    await expect(mux.setSessionEnv(seat, "OPENRIG_RUN_GRANT_ABC", "x")).rejects.toThrow(/secret/);
    expect(await mux.hasSessionEnvBatch(seat, ["OPENRIG_RUNTIME", "NOPE"])).toEqual({ OPENRIG_RUNTIME: true, NOPE: false });
  });

  it("answers the gaps with a typed refusal, never a faked success", async () => {
    fresh();
    const seat = await create();
    const pane = store.get(seat)!.blockId;
    for (const result of [await mux.respawnPane(pane, "sh"), await mux.startPipePane(seat, `${server.dir}/t.log`),
      await mux.stopPipePane(seat), await mux.setRemainOnExit(pane, false)]) {
      expect(result).toMatchObject({ ok: false, code: "unsupported" });
    }
    expect(await mux.setRemainOnExit(pane, true)).toEqual({ ok: true });
    await expect(mux.readWindow(seat, "@x")).rejects.toMatchObject({ code: "no_windows" });
    expect(await mux.readPaneLastActivity(pane)).toBeNull();
    expect(await mux.lastClientActivity(seat)).toBeNull();
  });

  it("an unreachable server is transport_unavailable, never absent, and lists nothing", async () => {
    fresh();
    const seat = await create();
    const gone = new RexMultiplexer({ server: `unix://${server.dir}/missing.sock`, store, binary: REX });
    expect(await gone.probeSession(seat)).toMatchObject({ state: "transport_unavailable", reason: "server_unreachable" });
    expect(await gone.listSessions()).toEqual([]);
    expect(await gone.listPanes(seat)).toEqual([]);
    expect(await gone.isPaneDead(seat)).toBe(false);
    expect(await gone.sendText(seat, "x")).toMatchObject({ ok: false, reason: "server_unreachable" });
    await expect(gone.lastClientActivity(seat)).rejects.toThrow();
  });
});

describe.skipIf(!hasRex)("RexMultiplexer with restore on (R1 canary, R2 restore)", () => {
  let server: TestServer;
  beforeAll(async () => { server = await startServer(true); });
  afterAll(async () => { await server.stop(); fs.rmSync(server.dir, { recursive: true, force: true }); });

  it("keeps a seat's secrets out of Rex's state while live, stopped, restored and destroyed (R1)", async () => {
    const store = new MemoryRexSeatStore();
    const mux = new RexMultiplexer({ server: server.socket, store, binary: REX });
    mux.launchEnvironment = () => ({ inheritTmuxEnvironment: false, env: { PATH: process.env.PATH, HOME: process.env.HOME } });
    const canary = `canary${randomUUID().replace(/-/g, "")}`;
    const seat = name();
    expect(await mux.createSession(seat, server.dir, { OPENRIG_NODE_ID: "n-canary", OPENRIG_ACTIVITY_HOOK_TOKEN: canary })).toEqual({ ok: true });
    expect(store.get(seat)!.env).not.toHaveProperty("OPENRIG_ACTIVITY_HOOK_TOKEN");
    // The seat's shell has it: its length goes to a file, never the value.
    await until(() => mux.getPaneCommand(seat), command => command !== null && command !== "sh");
    await mux.sendText(seat, `printf %s "$OPENRIG_ACTIVITY_HOOK_TOKEN" | wc -c > ${server.dir}/len`);
    await mux.sendKeys(seat, ["Enter"]);
    await until(async () => fs.existsSync(`${server.dir}/len`) && fs.readFileSync(`${server.dir}/len`, "utf8").trim(), v => v === String(canary.length));
    expect(fs.readFileSync(`${server.dir}/len`, "utf8").trim()).toBe(String(canary.length));
    const state = `${server.dir}/state`;
    // Positive control: the seat's label is in Rex's state, so the search reads those files.
    expect(filesContaining(state, seat).length).toBeGreaterThan(0);
    expect(filesContaining(server.dir, canary)).toEqual([]);
    await server.restart();
    expect(filesContaining(server.dir, canary)).toEqual([]);
    expect(await mux.killSession(seat)).toEqual({ ok: true });
    await server.stop();
    expect(filesContaining(server.dir, canary)).toEqual([]);
    await server.restart();
  });

  it("a block restored by a restarted server is not the seat: absent, no input, still closed by OpenRig (R2)", async () => {
    const store = new MemoryRexSeatStore();
    const mux = new RexMultiplexer({ server: server.socket, store, binary: REX });
    const seat = name();
    expect(await mux.createSession(seat, server.dir, { OPENRIG_NODE_ID: "n-restore" })).toEqual({ ok: true });
    const before = store.get(seat)!;
    await server.restart();
    // The same IDs come back under a new server instance, with a new root process.
    const blocks = JSON.parse(rexApi(server.socket, "session.list_blocks", { session_id: before.sessionId })) as { blocks: Array<{ block_id: string }> };
    expect(blocks.blocks.map(b => b.block_id)).toEqual([before.blockId]);
    expect(await mux.probeSession(seat)).toEqual({ state: "absent", reason: "replaced_after_restore" });
    expect(await mux.hasSession(seat)).toBe(false);
    expect(await mux.sendText(seat, "echo should-not-run")).toMatchObject({ ok: false, code: "replaced_after_restore" });
    expect(await mux.sendKeys(seat, ["Enter"])).toMatchObject({ ok: false, code: "replaced_after_restore" });
    expect(await mux.getPanePid(seat)).toBeNull();
    expect(await mux.signalPaneProcess(seat, "TERM")).toMatchObject({ ok: false, code: "replaced_after_restore" });
    expect(await mux.resizeWindow(seat, 100, 30)).toMatchObject({ ok: false, code: "replaced_after_restore" });
    expect(await mux.killSession(seat)).toEqual({ ok: true });
    expect(() => rexApi(server.socket, "session.view", { session_id: before.sessionId })).toThrow();
  });
});
