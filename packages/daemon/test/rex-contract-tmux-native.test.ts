// Characterization tests for docs/rex-transport/contract.md: behaviour callers rely on that no other test pins.
// They run the real adapter against real tmux on a private `-L` server, never the default or the daemon's.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { execArgvCommand, execTmuxCommand } from "../src/adapters/tmux-exec.js";

const runFile = promisify(execFile);
let socket: string;
let dir: string;
let adapter: TmuxAdapter;

// Fixtures are made with -f /dev/null so the person's tmux.conf never shapes them.
const tmux = async (...args: string[]) => (await runFile("tmux", ["-L", socket, "-f", "/dev/null", ...args])).stdout;
const session = (name: string, command: string) => tmux("new-session", "-d", "-s", name, "-x", "80", "-y", "10", command);

beforeEach(() => {
  socket = `rex-contract-${process.pid}-${randomUUID().slice(0, 8)}`;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "rex-contract-"));
  adapter = new TmuxAdapter(execTmuxCommand, undefined, execArgvCommand, ["-L", socket]);
});

afterEach(async () => {
  await tmux("kill-server").catch(() => {});
  fs.rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("tmux contract characterization (real tmux, private -L server)", () => {
  it("listings answer [] when no server runs, and probeSession says transport_unavailable, never absent", async () => {
    expect(await adapter.listSessions()).toEqual([]);
    expect(await adapter.listWindows("seat@rig")).toEqual([]);
    expect(await adapter.listPanes("seat@rig")).toEqual([]);
    expect((await adapter.probeSession("seat@rig")).state).toBe("transport_unavailable");
  });

  it("with a server up, listing a missing session throws (callers read [] as 'maybe no server' only)", async () => {
    await session("other@rig", "sleep 60");
    // Callers rely on the throw, not on its wording.
    await expect(adapter.listPanes("seat@rig")).rejects.toThrow();
    await expect(adapter.listWindows("seat@rig")).rejects.toThrow();
    expect((await adapter.probeSession("seat@rig")).state).toBe("absent");
  });

  it("a name never matches its prefix neighbour on reads, probes and pane ops", async () => {
    await session("dev-impl@my-rig2", "printf 'neighbour\\n'; sleep 60");
    await expect.poll(() => adapter.capturePaneContent("dev-impl@my-rig2"), { timeout: 5000 }).toContain("neighbour");
    expect((await adapter.probeSession("dev-impl@my-rig")).state).toBe("absent");
    expect(await adapter.capturePaneContent("dev-impl@my-rig")).toBeNull();
    expect(await adapter.getPanePid("dev-impl@my-rig")).toBeNull();
    expect(await adapter.getPanePid("%99999")).toBeNull();
    await expect(adapter.listPanes("dev-impl@my-rig")).rejects.toThrow();
  });

  it("killing the last session ends the server: the next probe is transport_unavailable, not absent", async () => {
    await session("only@rig", "sleep 60");
    expect(await adapter.killSession("only@rig")).toMatchObject({ ok: true });
    // Callers that need a positive `absent` after a kill start an empty server first (restore, teardown, lifecycle).
    expect((await adapter.probeSession("only@rig")).state).toBe("transport_unavailable");
  });

  it("a write to a missing session or a stopped server fails; callers tell 'no server running' apart by its message", async () => {
    await session("other@rig", "sleep 60");
    // pipe-pane (like send-keys, respawn-pane and kill-session) reports the missing session as session_not_found.
    expect(await adapter.startPipePane("seat@rig", path.join(dir, "never.log"))).toMatchObject({ ok: false, code: "session_not_found" });
    // An option write fails too; its code depends on tmux's wording (unknown on 3.8), which no caller reads.
    expect(await adapter.setSessionOption("seat@rig", "status", "off")).toMatchObject({ ok: false });

    // A killed server leaves its socket file. rigspec-instantiator and rig-teardown match /no server running/ in the
    // message to tell this session_not_found from a missing session.
    const socketPath = (await tmux("display-message", "-p", "#{socket_path}")).trim();
    await tmux("kill-server");
    const stale = await adapter.startPipePane("seat@rig", path.join(dir, "never.log"));
    expect(stale).toMatchObject({ ok: false, code: "session_not_found" });
    expect(!stale.ok && stale.message).toMatch(/no server running/);

    // With no socket file at all the write still fails (its code, unknown on 3.8, is not relied on), and the probe
    // still says transport_unavailable.
    fs.rmSync(socketPath, { force: true });
    expect(await adapter.startPipePane("seat@rig", path.join(dir, "never.log"))).toMatchObject({ ok: false });
    expect((await adapter.probeSession("seat@rig")).state).toBe("transport_unavailable");
  });

  it("a pane kept by remain-on-exit reads dead and keeps its id once its process exited", async () => {
    // The process exits only once remain-on-exit is set, so the pane can't close (and end the server) first.
    const release = path.join(dir, "release");
    await session("seat@rig", `sh -c 'while [ ! -e "${release}" ]; do sleep 0.05; done; exit 3'`);
    const [pane] = await adapter.listPanes("seat@rig");
    expect(await adapter.setRemainOnExit(pane!.id, true)).toEqual({ ok: true });
    expect(await adapter.getPanePid(pane!.id)).toBeGreaterThan(0);
    fs.writeFileSync(release, "");
    await expect.poll(() => adapter.isPaneDead(pane!.id), { timeout: 5000 }).toBe(true);
    expect((await adapter.listPanes("seat@rig")).map(p => p.id)).toEqual([pane!.id]);
    // The dead pane's pid is version-dependent (null on 3.8, where tmux clears #{pane_pid}); never throws.
    const deadPid = await adapter.getPanePid(pane!.id);
    expect(deadPid === null || deadPid > 0).toBe(true);
  });

  it("respawnPane refuses a live pane, and on a dead pane keeps its id and its scrollback", async () => {
    await session("seat@rig", "sh -c 'printf \"before-respawn\\n\"; sleep 60'");
    const [pane] = await adapter.listPanes("seat@rig");
    await expect.poll(() => adapter.capturePaneContent(pane!.id), { timeout: 5000 }).toContain("before-respawn");

    // The refusal is the handover's safety check: never respawn over a live retiree.
    expect(await adapter.respawnPane(pane!.id, "sh -c 'sleep 60'")).toMatchObject({ ok: false });
    await expect.poll(() => adapter.capturePaneContent(pane!.id), { timeout: 1000 }).toContain("before-respawn");

    expect(await adapter.setRemainOnExit(pane!.id, true)).toEqual({ ok: true });
    await adapter.signalPid((await adapter.getPanePid(pane!.id))!, "TERM");
    await expect.poll(() => adapter.isPaneDead(pane!.id), { timeout: 5000 }).toBe(true);

    expect(await adapter.respawnPane(pane!.id, "sh -c 'printf \"after-respawn\\n\"; sleep 60'")).toMatchObject({ ok: true });
    await expect.poll(() => adapter.capturePaneContent(pane!.id, 50), { timeout: 5000 }).toContain("after-respawn");
    expect(await adapter.capturePaneContent(pane!.id, 50)).toContain("before-respawn");
    expect((await adapter.listPanes("seat@rig")).map(p => p.id)).toEqual([pane!.id]);
  });

  it("a later startPipePane takes over the pane's output, and stopPipePane ends it", async () => {
    await session("seat@rig", "sh");
    const [pane] = await adapter.listPanes("seat@rig");
    const first = path.join(dir, "first.log");
    const second = path.join(dir, "second.log");
    // The terminal broker pipes again on each attach: the newest pipe must get the output.
    expect(await adapter.startPipePane("seat@rig", first)).toEqual({ ok: true });
    expect(await adapter.startPipePane("seat@rig", second)).toEqual({ ok: true });
    await tmux("send-keys", "-t", pane!.id, "-l", "echo one-marker");
    await tmux("send-keys", "-t", pane!.id, "Enter");
    await expect.poll(() => fs.existsSync(second) && fs.readFileSync(second, "utf8"), { timeout: 5000 }).toContain("one-marker");

    expect(await adapter.stopPipePane("seat@rig")).toEqual({ ok: true });
    expect((await tmux("display-message", "-p", "-t", pane!.id, "#{pane_pipe}")).trim()).toBe("0");
  });

  it("a blank pane captures as blank lines, not null (unrun-launch reads it that way)", async () => {
    await session("seat@rig", "sleep 60");
    const [pane] = await adapter.listPanes("seat@rig");
    const text = await adapter.capturePaneScreen(pane!.id);
    expect(text).not.toBeNull();
    expect(text!.trim()).toBe("");
    expect(text!.split("\n").length).toBeGreaterThanOrEqual(10);
    const recent = await adapter.capturePaneContent(pane!.id);
    expect(recent).not.toBeNull();
    expect(recent!.trim()).toBe("");
  });
});
