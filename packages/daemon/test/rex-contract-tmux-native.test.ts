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
    await expect(adapter.listPanes("seat@rig")).rejects.toThrow(/can't find session/);
    await expect(adapter.listWindows("seat@rig")).rejects.toThrow(/can't find session/);
    expect((await adapter.probeSession("seat@rig")).state).toBe("absent");
  });

  it("a name never matches its prefix neighbour on reads, probes and pane ops", async () => {
    await session("dev-impl@my-rig2", "printf 'neighbour\\n'; sleep 60");
    await expect.poll(() => adapter.capturePaneContent("dev-impl@my-rig2"), { timeout: 5000 }).toContain("neighbour");
    expect((await adapter.probeSession("dev-impl@my-rig")).state).toBe("absent");
    expect(await adapter.capturePaneContent("dev-impl@my-rig")).toBeNull();
    expect(await adapter.getPanePid("dev-impl@my-rig")).toBeNull();
    await expect(adapter.listPanes("dev-impl@my-rig")).rejects.toThrow(/can't find session/);
  });

  it("killing the last session ends the server: the next probe is transport_unavailable, not absent", async () => {
    await session("only@rig", "sleep 60");
    expect(await adapter.killSession("only@rig")).toMatchObject({ ok: true });
    // Callers that need a positive `absent` after a kill start an empty server first (restore, teardown, lifecycle).
    expect((await adapter.probeSession("only@rig")).state).toBe("transport_unavailable");
  });

  it("a write's failure code depends on which tmux command reported the missing session", async () => {
    await session("other@rig", "sleep 60");
    // pipe-pane, send-keys, respawn-pane and kill-session say "can't find session": session_not_found.
    const piped = await adapter.startPipePane("seat@rig", path.join(dir, "never.log"));
    expect(piped).toMatchObject({ ok: false, code: "session_not_found" });
    expect(!piped.ok && piped.message).toMatch(/can't find session/);
    // set-option on `=name:` says "no such session" on tmux 3.8, which classifyWriteError leaves as unknown.
    const option = await adapter.setSessionOption("seat@rig", "status", "off");
    expect(option).toMatchObject({ ok: false, code: "unknown" });
    expect(!option.ok && option.message).toMatch(/no such session/);

    // A killed server leaves its socket file: tmux says "no server running", which shares session_not_found.
    const socketPath = (await tmux("display-message", "-p", "#{socket_path}")).trim();
    await tmux("kill-server");
    const stale = await adapter.startPipePane("seat@rig", path.join(dir, "never.log"));
    expect(stale).toMatchObject({ ok: false, code: "session_not_found" });
    expect(!stale.ok && stale.message).toMatch(/no server running/);

    // With no socket file at all tmux says "error connecting to", which classifyWriteError does not know.
    fs.rmSync(socketPath, { force: true });
    const gone = await adapter.startPipePane("seat@rig", path.join(dir, "never.log"));
    expect(gone).toMatchObject({ ok: false, code: "unknown" });
    expect(!gone.ok && gone.message).toMatch(/error connecting to/);
  });

  it("display-message reads of a missing target succeed with empty fields: dead is false, pid null, start time set", async () => {
    await session("other@rig", "sleep 60");
    // tmux 3.8 exits 0 for display-message on a missing pane or session, so the adapter's catch branches don't run.
    expect(await adapter.isPaneDead("%99999")).toBe(false);
    expect(await adapter.isPaneDead("nobody@rig")).toBe(false);
    expect(await adapter.getPanePid("%99999")).toBeNull();
    expect(await adapter.getPanePid("nobody@rig")).toBeNull();
    // Server-scoped fields still expand: a missing session reads the server's start time, not null.
    expect(await adapter.serverStartTime("nobody@rig")).toBe(await adapter.serverStartTime("other@rig"));
  });

  it("a pane kept by remain-on-exit reads dead, and has no pid once its process exited", async () => {
    await session("seat@rig", "sh -c 'sleep 0.3; exit 3'");
    const [pane] = await adapter.listPanes("seat@rig");
    expect(await adapter.setRemainOnExit(pane!.id, true)).toEqual({ ok: true });
    expect(await adapter.getPanePid(pane!.id)).toBeGreaterThan(0);
    await expect.poll(() => adapter.isPaneDead(pane!.id), { timeout: 5000 }).toBe(true);
    // tmux 3.8 clears #{pane_pid} for a dead pane (codex-runtime-adapter's comment assumes it keeps the exited pid).
    expect(await adapter.getPanePid(pane!.id)).toBeNull();
    expect((await adapter.listPanes("seat@rig")).map(p => p.id)).toEqual([pane!.id]);
  });

  it("respawnPane refuses a live pane, and on a dead pane keeps its id and its scrollback", async () => {
    await session("seat@rig", "sh -c 'printf \"before-respawn\\n\"; sleep 60'");
    const [pane] = await adapter.listPanes("seat@rig");
    await expect.poll(() => adapter.capturePaneContent(pane!.id), { timeout: 5000 }).toContain("before-respawn");

    const live = await adapter.respawnPane(pane!.id, "sh -c 'sleep 60'");
    expect(live).toMatchObject({ ok: false });
    expect(!live.ok && live.message).toMatch(/still active/);

    expect(await adapter.setRemainOnExit(pane!.id, true)).toEqual({ ok: true });
    await adapter.signalPid((await adapter.getPanePid(pane!.id))!, "TERM");
    await expect.poll(() => adapter.isPaneDead(pane!.id), { timeout: 5000 }).toBe(true);

    expect(await adapter.respawnPane(pane!.id, "sh -c 'printf \"after-respawn\\n\"; sleep 60'")).toMatchObject({ ok: true });
    await expect.poll(() => adapter.capturePaneContent(pane!.id, 50), { timeout: 5000 }).toContain("after-respawn");
    expect(await adapter.capturePaneContent(pane!.id, 50)).toContain("before-respawn");
    expect((await adapter.listPanes("seat@rig")).map(p => p.id)).toEqual([pane!.id]);
  });

  it("startPipePane replaces an earlier pipe on the same pane, and the pipe ends with the pane's process", async () => {
    await session("seat@rig", "sh");
    const [pane] = await adapter.listPanes("seat@rig");
    const first = path.join(dir, "first.log");
    const second = path.join(dir, "second.log");
    expect(await adapter.startPipePane("seat@rig", first)).toEqual({ ok: true });
    expect(await adapter.startPipePane("seat@rig", second)).toEqual({ ok: true });
    await tmux("send-keys", "-t", pane!.id, "-l", "echo one-marker");
    await tmux("send-keys", "-t", pane!.id, "Enter");
    await expect.poll(() => fs.existsSync(second) && fs.readFileSync(second, "utf8"), { timeout: 5000 }).toContain("one-marker");
    expect(fs.existsSync(first) ? fs.readFileSync(first, "utf8") : "").not.toContain("one-marker");

    // The pipe closes when the pane's process exits, so a respawned pane is not piped until someone pipes it again.
    expect(await adapter.setRemainOnExit(pane!.id, true)).toEqual({ ok: true });
    await adapter.signalPid((await adapter.getPanePid(pane!.id))!, "KILL");
    await expect.poll(() => adapter.isPaneDead(pane!.id), { timeout: 5000 }).toBe(true);
    expect((await tmux("display-message", "-p", "-t", pane!.id, "#{pane_pipe}")).trim()).toBe("0");
    expect(await adapter.respawnPane(pane!.id, "sh -c 'printf \"two-marker\\n\"; sleep 60'")).toMatchObject({ ok: true });
    await expect.poll(() => adapter.capturePaneContent(pane!.id), { timeout: 5000 }).toContain("two-marker");
    expect(fs.readFileSync(second, "utf8")).not.toContain("two-marker");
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
