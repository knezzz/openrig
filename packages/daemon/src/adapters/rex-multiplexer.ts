import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { userInfo } from "node:os";
import { join as pathJoin } from "node:path";
import { promisify } from "node:util";
import type { ComposerSnapshot } from "../domain/composer-prompts.js";
import { removeParentSessionEnv } from "../domain/parent-session-env.js";
import { readProcessChildrenNow, readProcessTableCensusNow } from "../domain/process-table.js";
import { addSeatRuntimeDir } from "../domain/seat-runtime-dir.js";
import { DeliveryGuardError, type SeatDeliveryGuard } from "../domain/seat-delivery-guard.js";
import { inspectComposerInput } from "../domain/session-transport.js";
import type { TerminalServerObservation } from "../domain/terminal-server-reachability.js";
import { createRexCliTransport, RexError, type RexTransport } from "../domain/terminal/rex-transport.js";
import type { SeatMultiplexer } from "./multiplexer.js";
import type { RexSeatRecord, RexSeatStore } from "./rex-seat-store.js";
import { shellQuote } from "./shell-quote.js";
import { isTmuxCredentialEnvKey } from "./tmux-credential-env.js";
import {
  CAPTURE_BATCH, defaultTmuxFileOps, notAppliedNotice, noticeLine, SeatProcessLimitsNotApplied, tmuxStagingDir,
  type PaneCapture, type PaneTerminal, type ProcessLimitsMode, type SeatEnvironmentReconciliation, type SeatLaunchPolicy,
  type SeatProcessLimits, type SeatProcessLimitsNotice, type SeatProcessLimitsProblem, type SeatProcessLimitsReport,
  type SessionProbe, type StandbyProcesses, type StandbySignalWitness, type StopPhase, type TmuxCursorPosition,
  type TmuxFileOps, type TmuxPane, type TmuxResult, type TmuxSession, type TmuxWindow,
} from "./tmux.js";

const runFile = promisify(execFile);
const TERMINAL = "com.superlogical.terminal.";
const SHELL_FLAVOR = "com.superlogical.terminal.shell";
/** One API reply is capped at 1 MiB; pages are read below that (format and blob_read lower larger values to it). */
const PAGE_BYTES = 960 * 1024;

/** Why a Rex answer is what it is (docs/rex-transport/gap-map.md, finding 1), next to today's tmux-shaped codes. */
export type RexReason = "server_unreachable" | "session_absent" | "pane_absent" | "refused" | "replaced_after_restore" | "unknown";
export type RexSessionProbe = SessionProbe & { reason?: RexReason };
type RexResult = TmuxResult & { reason?: RexReason };

const fail = (code: string, message: string, reason?: RexReason): RexResult =>
  ({ ok: false, code, message, ...(reason ? { reason } : {}) });
const unsupported = (what: string): TmuxResult =>
  ({ ok: false, code: "unsupported", message: `${what} is not supported on a Rex seat yet.` });

function reasonOf(error: unknown): RexReason {
  if (!(error instanceof RexError)) return "unknown";
  if (error.kind === "unavailable") return "server_unreachable";
  if (error.code === "session_not_found") return "session_absent";
  if (error.code === "not_found") return "pane_absent";
  if (error.code === "conflict") return "refused";
  return "unknown";
}

/** A failed Rex write as a result: a missing session keeps tmux's `session_not_found`; an unreachable server is never
 *  read as a missing session, because a restarting Rex server brings its sessions back. */
function writeFailure(error: unknown): RexResult {
  if (error instanceof DeliveryGuardError) {
    return { ok: false, code: error.code, message: error.message, ...(error.inputReadFailure ? { inputReadFailure: error.inputReadFailure } : {}) };
  }
  const reason = reasonOf(error);
  const message = error instanceof Error ? error.message : String(error);
  const code = reason === "session_absent" ? "session_not_found" : reason === "pane_absent" ? "pane_not_found" : reason;
  return fail(code, message, reason);
}

/** CSI, OSC and other escape sequences out of a vt row, leaving its text. */
// eslint-disable-next-line no-control-regex
const ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[P^_][^\x1b]*\x1b\\|\x1b[@-Z\\-_]/g;
// eslint-disable-next-line no-control-regex
const CURSOR_FORWARD = /\x1b\[(\d*)C/g;
const plain = (row: string): string => row.replace(ESCAPES, "").replace(/\s+$/, "");

/** tmux key names (what callers and the web UI send) as Rex key events; anything else is literal text, as send-keys
 *  types an unknown word. Rex encodes each event for the program's current modes, as a real key press is. */
const NAMED_KEYS: Readonly<Record<string, string>> = {
  Enter: "enter", "C-m": "enter", KPEnter: "enter", Tab: "tab", Escape: "escape", BSpace: "backspace", Space: "space",
  DC: "delete", IC: "insert", Home: "home", End: "end", PgUp: "page_up", PPage: "page_up", PgDn: "page_down",
  NPage: "page_down", Up: "arrow_up", Down: "arrow_down", Left: "arrow_left", Right: "arrow_right",
};

type KeyInput = { event: Record<string, unknown> } | { text: string };

/** One tmux key argument as Rex input, or null for the empty redraw nudge (`""`), which sends nothing. */
export function rexKey(key: string): KeyInput | null {
  if (key === "") return null;
  if (key === "BTab") return { event: { key: "tab", action: "press", mods: "shift" } };
  const named = NAMED_KEYS[key];
  if (named) return { event: { key: named, action: "press", ...(named === "space" ? { text: " ", unshifted_codepoint: 32 } : {}) } };
  const fn = /^F([1-9]|1[0-2])$/.exec(key);
  if (fn) return { event: { key: `f${fn[1]}`, action: "press" } };
  // Rex's ctrl+m sends nothing (gap map), and C-m is Enter above.
  const ctrl = /^C-([a-zA-Z])$/.exec(key);
  if (ctrl) {
    const letter = ctrl[1]!.toLowerCase();
    return { event: { key: `key_${letter}`, action: "press", mods: "ctrl", unshifted_codepoint: letter.charCodeAt(0) } };
  }
  const meta = /^M-(.)$/u.exec(key);
  if (meta) return { text: `\x1b${meta[1]}` };
  return { text: key };
}

/** The OS start time of a process (`ps -o lstart=`), in the C locale and UTC so the daemon's own TZ and locale never
 *  change it (a stored value must still match after a time zone change or a launchd start); null when it isn't running. */
export async function processStartTime(pid: number): Promise<string | null> {
  try {
    const out = (await runFile("ps", ["-o", "lstart=", "-p", String(pid)],
      { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC0" } })).stdout.trim();
    return out || null;
  } catch { return null; }
}

/** Reads a Rex result in pages: `tailBytes` from its end (the whole result when it fits), dropping a cut first line. */
async function readPaged(first: Record<string, unknown>, page: (offset: number) => Promise<Record<string, unknown>>,
  tailBytes: number): Promise<{ text: string; whole: boolean }> {
  const content = typeof first["content"] === "string" ? first["content"] : "";
  if (first["eof"] !== false) return { text: content, whole: true };
  const total = Number(first["total"]);
  if (!Number.isFinite(total)) throw new Error("Rex format reply had no total");
  let offset = Math.max(0, total - tailBytes);
  const start = offset;
  let text = "";
  for (;;) {
    const part = await page(offset);
    const data = typeof part["data"] === "string" ? part["data"] : "";
    text += data;
    offset += Buffer.byteLength(data, "utf8");
    if (part["eof"] === true || data === "") break;
  }
  return start > 0 ? { text: text.slice(text.indexOf("\n") + 1), whole: false } : { text, whole: true };
}

export interface RexMultiplexerOptions {
  /** The resolved Rex server socket every call names (R3); there is no default. */
  server: string;
  store: RexSeatStore;
  /** The `rex` binary; found the way rex-transport.ts finds it when left out. */
  binary?: string;
  /** For tests: the transport, already bound to `server`. */
  transport?: RexTransport;
  fileOps?: TmuxFileOps;
  /** The OS start time of a pid; replaceable in tests. */
  processStart?: (pid: number) => Promise<string | null>;
}

/**
 * OpenRig's seats in Rex sessions and blocks, behind the same seam as tmux (docs/rex-transport/gap-map.md).
 * - R1: no secret in a block's options. The seat's whole launch environment travels in a staged 0600 file that its
 *   command sources and deletes; the block's `env` is left empty.
 * - R2: a block whose server instance or root process isn't the one recorded at creation is not the seat: probes say
 *   `absent` (`replaced_after_restore`), and no input or signal is sent to it. OpenRig still closes it (killSession),
 *   since it owns that session ID.
 * - R3: one named server, given at construction; no call is made without it.
 * Seats are one session, one window, one block. The block ID is the seat's pane id across the seam.
 */
export class RexMultiplexer implements SeatMultiplexer {
  launchEnvironment?: () => SeatLaunchPolicy;
  seatProcessLimits?: (nodeId: string) => SeatProcessLimits | undefined;
  seatSliceRig?: (nodeId: string) => string | undefined;
  seatInEnvironmentGuest?: (nodeId: string, session?: string) => boolean;
  serverObserver?: (observation: TerminalServerObservation, startedIn?: number) => void;
  serverEpoch?: () => number;

  private readonly transport: RexTransport;
  private readonly store: RexSeatStore;
  private readonly server: string;
  private readonly fileOps: TmuxFileOps;
  private readonly processStart: (pid: number) => Promise<string | null>;
  private inputGuard?: SeatDeliveryGuard;
  private readonly freshProbes = new Map<string, string>();
  private readonly freshManaged = new Map<string, { nodeId: string; pane: string }>();
  private readonly stagedLaunches = new Map<string, { path: string; typed: string; read: boolean }>();

  constructor(opts: RexMultiplexerOptions) {
    const server = opts.server?.trim();
    if (!server) throw new Error("RexMultiplexer needs the Rex server's socket: it never falls back to the default server.");
    this.server = server;
    this.transport = opts.transport ?? createRexCliTransport({
      env: { ...process.env, REX_SERVER: server },
      ...(opts.binary ? { binary: () => opts.binary! } : {}),
    });
    this.store = opts.store;
    this.fileOps = opts.fileOps ?? defaultTmuxFileOps();
    this.processStart = opts.processStart ?? processStartTime;
  }

  // ---- Rex calls ----

  private request(method: string, params: unknown = {}): Promise<Record<string, unknown>> {
    return this.transport.request(method, params);
  }

  private block(record: RexSeatRecord, method: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.request(TERMINAL + method, { session_id: record.sessionId, block_id: record.blockId, args });
  }

  private readServerEpoch(): number | undefined {
    try { return this.serverEpoch?.(); } catch { return undefined; }
  }

  private noteServer(error: unknown, startedIn?: number): void {
    const observation: TerminalServerObservation = reasonOf(error) === "server_unreachable"
      ? { reachable: false, cause: (error as Error).message } : { reachable: true };
    try { this.serverObserver?.(observation, startedIn); } catch { /* reporting only */ }
  }

  /** A seat by its block ID, or by its session name in tmux target form (`=name`, `name:0`, `=name:0.0`), as callers
   *  written for tmux address it. */
  private resolve(target: string): RexSeatRecord | undefined {
    return target.startsWith("block:") ? this.store.byBlock(target) : this.store.get(target.replace(/^=/, "").split(":")[0]!);
  }

  /** R2: whether the block still runs the process this seat was created with, on the same server instance. A block whose
   *  root has exited is still the seat's (dead, not replaced). Throws when Rex can't be read. `known` is a `process`
   *  answer the caller has just read, so it isn't read twice. */
  private async replaced(record: RexSeatRecord, known?: Record<string, unknown>): Promise<boolean> {
    const status = await this.request("server.status");
    if (status["instance_id"] !== record.instanceId) return true;
    const child = (known ?? await this.block(record, "process"))["child"] as { pid?: unknown } | null | undefined;
    if (!child || typeof child.pid !== "number") return false;
    if (child.pid !== record.rootPid) return true;
    const start = await this.processStart(child.pid);
    if (start !== null) return start !== record.rootStart;
    // No start time: the root may have just exited (dead, not replaced). Only a fresh Rex answer decides that.
    const again = (await this.block(record, "process"))["child"] as { pid?: unknown } | null | undefined;
    if (!again || again.pid !== child.pid) return false;
    throw new Error(`the start time of the seat's root process ${child.pid} could not be read`);
  }

  /** The seat's record for an input or signal, or the refusal: no record, or a block restored from a previous server. */
  private async writable(target: string): Promise<RexSeatRecord | RexResult> {
    const record = this.resolve(target);
    if (!record) return fail("session_not_found", `No Rex seat is recorded for "${target}".`, "session_absent");
    try {
      if (await this.replaced(record)) {
        return fail("replaced_after_restore", `The Rex block for "${record.session}" was restored by a restarted Rex server and no longer runs this seat's process; nothing was sent to it.`, "replaced_after_restore");
      }
    } catch (error) { return writeFailure(error); }
    return record;
  }

  // ---- the delivery guard (as in TmuxAdapter: the guard's callbacks read this multiplexer) ----

  get deliveryGuard(): SeatDeliveryGuard | undefined { return this.inputGuard; }
  set deliveryGuard(guard: SeatDeliveryGuard | undefined) {
    this.inputGuard = guard;
    guard?.attachInputInspection(async (target, owned) => inspectComposerInput(await this.captureComposerSnapshot(target.pane ?? target.session), null, owned), async target => {
      if (!target.pane) return true;
      const probe = await this.probeSession(target.session);
      if (probe.state === "absent") return true;
      if (probe.state !== "present") return false;
      const panes = await this.listPanes(target.session);
      return panes.length === 1 && panes[0]!.id === target.pane && await this.isPaneDead(target.pane);
    }, target => this.lastClientActivity(target.session), target => this.cancelPaneMode(target.session));
  }

  /** Option B, chosen until the person decides: no client-activity hold on Rex seats. Rex reports no per-client input
   *  time or read-only flag, so the guard keeps only its draft-aware composer reads. A failed read still throws, so the
   *  guard holds (#3076). shortcut: RF-5, per-block last human input; replace this when Rex has it. */
  async lastClientActivity(_session: string): Promise<number | null> {
    await this.request("client.list");
    return null;
  }

  humanInput<T>(target: string, fn: () => Promise<T>): Promise<T> {
    return this.deliveryGuard ? this.deliveryGuard.humanInput(target, fn) : fn();
  }

  /** shortcut: copied from TmuxAdapter.guardedInput (minus tmux's error wording); share it once the guard moves off the
   *  adapter (slice 5, contract finding 3). */
  private async guardedInput(target: string, write: (pane: string, beforeWrite: () => void, nodeId?: string) => Promise<TmuxResult>,
    allowAbsent = false, inputKind: "control" | "text" | "keys" = "control"): Promise<TmuxResult> {
    const guard = this.deliveryGuard;
    if (!guard) return write(target, () => {});
    try {
      const probePane = this.freshProbes.get(target);
      if (probePane && !guard.maybeTarget(target)) {
        const panes = await this.listPanes(target);
        if (panes.length !== 1 || panes[0]!.id !== probePane) throw new Error("Private probe target changed; no input written.");
        return await write(probePane, () => {});
      }
      const created = this.freshManaged.get(target);
      const identity = created?.nodeId ?? target;
      return await guard.input(identity, async () => {
        const bound = guard.target(identity);
        const fresh = created?.nodeId === bound.nodeId && guard.ownsLifecycle(bound.nodeId);
        let panes: TmuxPane[];
        try { panes = await this.listPanes(fresh ? target : bound.session); }
        catch (error) {
          guard.checkInput(identity);
          // Only a server's positive "no such session": a restored block (R2) is still OpenRig's to close.
          if (allowAbsent && (await this.probeSession(bound.session)).reason === "session_absent") {
            guard.checkInput(identity);
            return { ok: false, code: "session_not_found", message: (error as Error).message };
          }
          throw error;
        }
        const pane = fresh ? created.pane : bound.pane;
        const delivery = inputKind === "text" || inputKind === "keys";
        // Unlike tmux, a Rex session outlives its last window: an empty one OpenRig recorded is still its to close.
        const emptyRecorded = allowAbsent && panes.length === 0 && this.store.get(fresh ? target : bound.session) !== undefined;
        if (!pane || (!emptyRecorded && (delivery ? !panes.some(candidate => candidate.id === pane) : panes.length !== 1 || panes[0]!.id !== pane))) {
          throw new Error("Managed pane identity unavailable or changed; no input written.");
        }
        if (inputKind === "control" && guard.needsInputCheck(identity)) await guard.beforeInput(identity);
        return guard.input(identity, () => write(pane, () => guard.checkInput(identity), bound.nodeId));
      });
    } catch (error) {
      return { ok: false, code: (error as { code?: string }).code ?? "guard_target_unknown", message: String((error as Error).message),
        ...(error instanceof DeliveryGuardError && error.inputReadFailure ? { inputReadFailure: error.inputReadFailure } : {}) };
    }
  }

  // ---- lifecycle and probes ----

  /** Nothing to close: each call is its own `rex` run. */
  async closeControlClient(): Promise<void> {}

  /** OpenRig never starts a Rex server (it may be the person's): this says whether the named one answers. */
  async startServer(): Promise<TmuxResult> {
    try { await this.request("server.version"); return { ok: true }; }
    catch (error) { return writeFailure(error); }
  }

  async probeSession(name: string): Promise<RexSessionProbe> {
    const startedIn = this.readServerEpoch();
    const record = this.store.get(name);
    try {
      if (!record) {
        // Nothing recorded under this name: absent once the server answers (a label is never proof of a seat).
        await this.request("server.status");
        this.noteServer(null, startedIn);
        return { state: "absent", reason: "session_absent" };
      }
      await this.request("session.view", { session_id: record.sessionId });
      if (await this.replaced(record)) {
        this.noteServer(null, startedIn);
        return { state: "absent", reason: "replaced_after_restore" };
      }
      this.noteServer(null, startedIn);
      return { state: "present" };
    } catch (error) {
      const reason = reasonOf(error);
      if (reason === "server_unreachable") {
        this.noteServer(error, startedIn);
        return { state: "transport_unavailable", cause: (error as Error).message, reason };
      }
      this.noteServer(null, startedIn);
      if (reason === "session_absent") return { state: "absent", reason };
      // The session is there but the seat's block isn't: present, as a tmux session whose pane changed.
      if (reason === "pane_absent") return { state: "present" };
      throw error;
    }
  }

  async hasSession(name: string): Promise<boolean> {
    return (await this.probeSession(name)).state === "present";
  }

  /** Listings keep the contract: an unreachable server lists nothing, and callers confirm an empty list with a probe. */
  async listSessions(): Promise<TmuxSession[]> {
    try {
      const reply = await this.request("session.list");
      const sessions = (reply["sessions"] ?? []) as Array<{ session_id?: string; label?: string; created_at?: string; window_count?: number }>;
      // Only OpenRig's own seats: the server may be the person's, with sessions of their own (labels aren't unique, so
      // the recorded session ID decides).
      return sessions.flatMap(s => {
        const record = s.label ? this.store.get(s.label) : undefined;
        return record && record.sessionId === s.session_id
          ? [{ name: record.session, windows: s.window_count ?? 1, created: s.created_at ?? "", attached: false }] : [];
      });
    } catch (error) {
      if (reasonOf(error) === "server_unreachable") { this.noteServer(error); return []; }
      throw error;
    }
  }

  /** The recorded session, or a throw once the server answers that there is none (as tmux's can't-find-session);
   *  null when the server can't be reached. */
  private async sessionView(target: string): Promise<{ record: RexSeatRecord; view: Record<string, unknown> } | null> {
    const record = this.resolve(target);
    try {
      if (!record) {
        await this.request("server.status");
        throw new Error(`can't find session: ${target}`);
      }
      return { record, view: await this.request("session.view", { session_id: record.sessionId }) };
    } catch (error) {
      if (reasonOf(error) === "server_unreachable") { this.noteServer(error); return null; }
      throw error;
    }
  }

  async listWindows(sessionName: string): Promise<TmuxWindow[]> {
    const found = await this.sessionView(sessionName);
    if (!found) return [];
    const windows = (found.view["windows"] ?? []) as Array<{ window_id: string; label?: string; layers?: Array<{ blocks?: unknown[] }> }>;
    return windows.map((w, index) => ({
      index, name: w.label ?? "", active: w.window_id === found.view["active_window_id"],
      panes: (w.layers ?? []).reduce((n, layer) => n + (layer.blocks?.length ?? 0), 0),
    }));
  }

  async listPanes(target: string, allWindows = false): Promise<TmuxPane[]> {
    const found = await this.sessionView(target);
    if (!found) return [];
    const { record, view } = found;
    const windows = (view["windows"] ?? []) as Array<{ window_id: string; focused_block_id?: string; layers?: Array<{ blocks?: Array<{ block_id: string }> }> }>;
    const shown = allWindows ? windows : windows.filter(w => w.window_id === view["active_window_id"]);
    const blocks = shown.flatMap(w => (w.layers ?? []).flatMap(layer => layer.blocks ?? [])
      .map(b => ({ id: b.block_id, active: b.block_id === w.focused_block_id })));
    return Promise.all(blocks.map(async (b, index) => {
      const at = { ...record, blockId: b.id };
      const [size, proc] = await Promise.all([this.block(at, "size").catch(() => ({})), this.block(at, "process").catch(() => ({}))]);
      const cwd = ((proc as { child?: { cwd?: string } }).child?.cwd) ?? "";
      return { id: b.id, index, cwd, width: Number((size as { columns?: number }).columns ?? 0), height: Number((size as { rows?: number }).rows ?? 0), active: b.active };
    }));
  }

  /** The server's start, epoch seconds; a restarted server also has a new `instance_id` (R2 compares that). */
  async serverStartTime(_session: string): Promise<number | null> {
    try {
      const started = Date.parse(String((await this.request("server.status"))["started_at"]));
      return Number.isFinite(started) ? Math.floor(started / 1000) : null;
    } catch { return null; }
  }

  /** The seat's launch: what tmux's scoped launch gives a pane, without a secret in the block's options (R1). With a
   *  launch policy the shell starts from `env -i` plus the staged values; without one it keeps the block's environment
   *  (Rex's server environment minus TMUX) plus the seat's values, as a tmux pane keeps the server's. */
  private async launchCommand(seatEnv: Record<string, string>): Promise<{ command: string[]; file: string }> {
    const policy = this.launchEnvironment?.();
    const scoped = policy && !policy.inheritTmuxEnvironment;
    const selected: Record<string, string | undefined> = scoped ? { ...policy.env, ...seatEnv } : { ...seatEnv };
    if (scoped) { removeParentSessionEnv(selected); addSeatRuntimeDir(selected, policy.runtimeDir); }
    const exports = Object.entries(selected)
      .filter((entry): entry is [string, string] => entry[1] !== undefined
        && !["TMUX", "TMUX_PANE", "TERM", "TERM_PROGRAM", "TERM_PROGRAM_VERSION", "COLORTERM", "SHELL", "REX_BLOCK", "REX_BIN_DIR"].includes(entry[0]))
      .map(([key, value]) => {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error("Invalid environment name");
        return `export ${key}=${shellQuote(value)}`;
      });
    const file = this.fileOps.tmpName();
    await this.fileOps.writeFile(file, `/bin/rm -f -- ${shellQuote(file)}\n${exports.join("\n")}\nexec "$@"\n`, { mode: 0o600, flag: "wx" });
    const shell = await this.getDefaultShell() ?? "/bin/sh";
    // Rex gives each block its terminal identity and REX_BLOCK (the seat's identity inside the pane, gap map point 7).
    const reset = scoped
      ? 'exec /usr/bin/env -i -- TERM="$TERM" TERM_PROGRAM="${TERM_PROGRAM-}" TERM_PROGRAM_VERSION="${TERM_PROGRAM_VERSION-}" COLORTERM="${COLORTERM-}" REX_BLOCK="${REX_BLOCK-}" REX_BIN_DIR="${REX_BIN_DIR-}" SHELL="$0" /bin/sh "$@"'
      : 'SHELL="$0"; export SHELL; exec /bin/sh "$@"';
    return { command: ["/bin/sh", "-c", reset, shell, file, shell, "-l"], file };
  }

  /** Creates the session, then records its identity (R2). On any failure after the create, the session is destroyed. */
  private async createRecorded(name: string, cwd: string | undefined, command: string[], env: Record<string, string>): Promise<RexResult> {
    const existing = this.store.get(name);
    if (existing) {
      const probe = await this.probeSession(name).catch(() => null);
      if (probe?.state !== "absent" || probe.reason === "replaced_after_restore") {
        return fail("duplicate_session", `duplicate session: ${name} (a Rex seat is already recorded under this name)`);
      }
    }
    let sessionId: string | undefined;
    try {
      const created = await this.request("session.create", {
        label: name, idempotency_key: randomUUID(),
        initial_windows: [{ layout: { block: { flavor: SHELL_FLAVOR, options: {
          shell: "none", login: false, command, ...(cwd != null ? { cwd } : {}),
          exit: { on_completion: false }, size: { columns: 80, rows: 24 },
        } } } }],
      });
      sessionId = String(created["session_id"]);
      const blockId = String(((created["initial_windows"] as Array<{ block_ids: string[] }>)[0]!.block_ids)[0]);
      const status = await this.request("server.status");
      const probe = { sessionId, blockId } as RexSeatRecord;
      const child = (await this.block(probe, "process"))["child"] as { pid?: number } | null;
      const rootPid = child?.pid;
      const rootStart = typeof rootPid === "number" ? await this.processStart(rootPid) : null;
      if (typeof rootPid !== "number" || !rootStart) throw new Error("the new block's root process could not be read");
      this.store.put({ session: name, sessionId, blockId, instanceId: String(status["instance_id"]), rootPid, rootStart,
        env: Object.fromEntries(Object.entries(env).filter(([key]) => !isTmuxCredentialEnvKey(key))), options: {}, server: this.server });
      return { ok: true };
    } catch (error) {
      if (sessionId) await this.request("session.destroy", { session_id: sessionId }).catch(() => {});
      return writeFailure(error);
    }
  }

  async createSession(name: string, cwd?: string, env?: Record<string, string>,
    launchOpts?: { processLimitsMode?: ProcessLimitsMode }): Promise<TmuxResult> {
    const nodeId = env?.OPENRIG_NODE_ID;
    if (this.deliveryGuard && (!nodeId || !this.deliveryGuard.ownsLifecycle(nodeId))) {
      return { ok: false, code: "guard_lease_required", message: "Managed launch requires a lifecycle lease before terminal creation." };
    }
    const warnings: string[] = [];
    let processLimits: SeatProcessLimitsNotice | undefined;
    const problem = nodeId ? this.limitsProblem(nodeId) : null;
    if (problem) {
      // #3253: a fresh launch never starts without its limit; a recovery goes on with the warning.
      if (launchOpts?.processLimitsMode !== "recovery") {
        const refused = new SeatProcessLimitsNotApplied(problem);
        return { ok: false, code: `process_limits_${problem.kind}`, message: refused.message, retryable: false, processLimits: problem };
      }
      processLimits = notAppliedNotice(problem);
      warnings.push(noticeLine(processLimits));
    }
    const seatEnv = { OPENRIG_TRANSCRIPTS_LINES: "", OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS: "", ...env };
    let launch: { command: string[]; file: string };
    try { launch = await this.launchCommand(seatEnv); }
    catch (error) { return fail("launch_environment_failed", `The seat's launch environment couldn't be staged: ${(error as Error).message}`); }
    const result = await this.createRecorded(name, cwd, launch.command, seatEnv);
    if (!result.ok) {
      await this.fileOps.unlink(launch.file).catch(() => {});
      return result;
    }
    const record = this.store.get(name)!;
    if (this.deliveryGuard && nodeId) {
      this.deliveryGuard.noteFreshLifecyclePane(nodeId, record.blockId);
      this.freshManaged.set(name, { nodeId, pane: record.blockId });
    }
    return { ok: true, ...(warnings.length ? { warnings } : {}), ...(processLimits ? { processLimits } : {}) };
  }

  /** A private probe terminal: a plain login shell, no seat environment. */
  async createProbeSession(name: string, cwd?: string): Promise<TmuxResult> {
    if (this.deliveryGuard?.maybeTarget(name)) return { ok: false, code: "guard_target_managed", message: "A probe cannot reuse a managed seat." };
    const shell = await this.getDefaultShell() ?? "/bin/sh";
    const result = await this.createRecorded(name, cwd, [shell, "-l"], {});
    if (!result.ok) return result;
    const pane = this.store.get(name)!.blockId;
    this.freshProbes.set(name, pane);
    this.freshProbes.set(pane, pane);
    return { ok: true };
  }

  finishLaunchBinding(session: string): void { this.freshManaged.delete(session); }

  /** Ends the seat's Rex session, by the ID OpenRig recorded, whatever process is in it now (R2: a restored block is still
   *  OpenRig's to close). A session OpenRig has no record of is never touched. */
  async killSession(name: string, beforeEffect?: () => void | Promise<void>): Promise<TmuxResult> {
    let stopPhase: StopPhase = "none";
    const kill = async (beforeWrite: () => void): Promise<TmuxResult> => {
      const record = this.store.get(name);
      if (!record) return fail("session_not_found", `No Rex seat is recorded for "${name}"; nothing was closed.`, "session_absent");
      await beforeEffect?.();
      beforeWrite();
      stopPhase = "kill_attempted";
      try {
        await this.request("session.destroy", { session_id: record.sessionId });
      } catch (error) {
        const failed = writeFailure(error);
        if (failed.ok || failed.code !== "session_not_found") return failed;
        this.forget(name, record);
        return failed;
      }
      this.forget(name, record);
      return { ok: true };
    };
    if (this.deliveryGuard) {
      const result = await this.guardedInput(name, async (pane, beforeWrite, nodeId) => {
        const record = this.store.get(name);
        if (nodeId && record && record.env["OPENRIG_NODE_ID"] !== nodeId) {
          return { ok: false, code: "seat_target_unproven", message: `'${name}' was left running: its Rex session isn't recorded for this seat, so nothing was closed.` };
        }
        // A private probe is no seat, so the guard has no input lane for it (as tmux.ts killSession).
        if (this.freshProbes.get(name) === pane && !this.deliveryGuard!.maybeTarget(name) && !this.deliveryGuard!.maybeTarget(pane)) return kill(beforeWrite);
        return this.deliveryGuard!.input(this.freshManaged.get(name)?.nodeId ?? name, () => kill(beforeWrite));
      }, true);
      return beforeEffect || !result.ok ? { ...result, stopPhase } : result;
    }
    if (beforeEffect) return { ok: false, code: "guard_unavailable", message: "Checked stop requires the delivery guard.", stopPhase };
    const result = await kill(() => {});
    return result.ok ? result : { ...result, stopPhase };
  }

  private forget(name: string, record: RexSeatRecord): void {
    this.store.delete(name);
    this.freshProbes.delete(name);
    this.freshProbes.delete(record.blockId);
    this.freshManaged.delete(name);
  }

  async paneTerminal(pane: string): Promise<PaneTerminal | null> {
    const record = this.resolve(pane);
    if (!record) return null;
    try {
      const status = await this.request("server.status");
      // The instance ID changes on every server start, so it plays tmux's server start time.
      return { sessionName: record.session, sessionId: record.sessionId, server: { pid: String(status["pid"]), start: String(status["instance_id"]) } };
    } catch { return null; }
  }

  /** `session_id|instance_id|block_id`, only for the seat's own single block in the state the caller expects. */
  async standbyPaneIdentity(target: { session: string; pane: string; nodeId: string }, dead: boolean): Promise<string | null> {
    const record = this.store.get(target.session);
    if (!record || record.blockId !== target.pane || record.env["OPENRIG_NODE_ID"] !== target.nodeId) return null;
    try {
      const blocks = ((await this.request("session.list_blocks", { session_id: record.sessionId }))["blocks"] ?? []) as Array<{ block_id: string }>;
      if (blocks.length !== 1 || blocks[0]!.block_id !== record.blockId) return null;
      if (await this.isPaneDead(record.blockId) !== dead) return null;
      if (!dead && await this.replaced(record)) return null;
      return `${record.sessionId}|${record.instanceId}|${record.blockId}`;
    } catch { return null; }
  }

  // ---- runtime switch: refused on Rex until the swap design lands (gap map point 5) ----

  async swapRuntimeSwitchPanes(_input: { nodeId: string; stagingSession: string; canonicalSession: string; canonicalPane: string; stagedPane: string }): Promise<TmuxResult> {
    return unsupported("A runtime switch");
  }

  async adoptRuntimeSwitchStaging(_input: { nodeId: string; stagingSession: string; pane: string; generations: string[] }): Promise<TmuxResult> {
    return unsupported("A runtime switch");
  }

  async setRuntimeSwitchEnvironment(session: string, runtime: string, generation: string): Promise<TmuxResult> {
    return this.guardedInput(session, async (_pane, beforeWrite) => {
      const record = this.store.get(session);
      if (!record) return fail("session_not_found", `No Rex seat is recorded for "${session}".`, "session_absent");
      beforeWrite();
      this.store.put({ ...record, env: { ...record.env, OPENRIG_RUNTIME: runtime, OPENRIG_OCCUPANT_GENERATION: generation } });
      return { ok: true };
    });
  }

  // ---- input ----

  /** Bracketed by default: a Rex paste event, which Rex brackets when the program turned bracketed paste on, as tmux's
   *  `paste-buffer -p`; LF stays LF. `bracketed: false` writes the bytes as keystrokes. */
  async sendText(target: string, text: string, beforeInput?: () => void, options?: { bracketed?: boolean; beforePaste?: (pane: string) => Promise<void> }): Promise<TmuxResult> {
    return this.guardedInput(target, (pane, beforeWrite) => {
      const guard = this.deliveryGuard;
      const identity = this.freshManaged.get(target)?.nodeId ?? target;
      const checkDraft = guard?.needsInputCheck(identity);
      const policy = checkDraft || options?.beforePaste ? {
        beforePaste: async () => {
          await options?.beforePaste?.(pane);
          const checks = async () => { beforeWrite(); beforeInput?.(); };
          const enter = async () => { beforeWrite(); beforeInput?.(); return (await this.sendKeysUnchecked(pane, ["Enter"])).ok; };
          if (checkDraft) await guard!.beforeInput(identity, false, text, { checks, enter });
        },
        afterPaste: async () => { if (checkDraft) await guard!.notePasted(identity, text); },
      } : undefined;
      return this.sendTextUnchecked(pane, text, () => { beforeWrite(); beforeInput?.(); }, options?.bracketed, policy);
    }, false, "text");
  }

  private async sendTextUnchecked(target: string, text: string, beforeWrite: () => void, bracketed = true,
    policy?: { beforePaste: () => Promise<void>; afterPaste: () => Promise<void> }): Promise<TmuxResult> {
    const record = await this.writable(target);
    if ("ok" in record) return record;
    try {
      // Rex accepts a write to an exited program and reports its bytes as written; refuse it instead.
      if (await this.isPaneDead(record.blockId)) return fail("pane_dead", `The seat's process in "${record.session}" has exited; nothing was written.`);
      if (policy) await policy.beforePaste();
      beforeWrite();
      if (bracketed) {
        await this.request("block.event", { session_id: record.sessionId, block_id: record.blockId, event: { type: "paste", payload: { text } } });
      } else {
        await this.block(record, "write", { data: text });
      }
      if (policy) await policy.afterPaste();
      return { ok: true };
    } catch (error) { return writeFailure(error); }
  }

  /** Launch a POSIX command in the seat's shell the way TmuxAdapter does: a short invocation typed, the command in a
   *  private script the shell removes when it reads it. shortcut: copied from TmuxAdapter.sendShellCommandUnchecked;
   *  share it when launches move off the adapter. */
  async sendShellCommand(target: string, command: string, beforeInput?: () => void,
    options: { stageIfLong?: boolean; execInScript?: boolean; sourceInPane?: boolean; posix?: boolean; onInvocation?: (invocation: string) => void } = {}): Promise<TmuxResult> {
    return this.guardedInput(target, () => this.sendShellCommandUnchecked(target, command, beforeInput, options));
  }

  private async sendShellCommandUnchecked(target: string, command: string, beforeInput: (() => void) | undefined,
    options: { stageIfLong?: boolean; execInScript?: boolean; sourceInPane?: boolean; posix?: boolean; onInvocation?: (invocation: string) => void }): Promise<TmuxResult> {
    const commandBytes = Buffer.byteLength(command, "utf8");
    const paneShell = options.sourceInPane ? (await this.getPaneCommand(target) ?? "").replace(/^-/, "") : "";
    const sourceInPane = ["bash", "zsh", "sh", "dash", "ksh"].includes(paneShell);
    let path = options.stageIfLong && commandBytes <= 512 ? undefined : this.fileOps.tmpName();
    let invocation = path ? sourceInPane ? `( . ${shellQuote(path)} )` : `/bin/sh ${shellQuote(path)}` : command;
    if (path && paneShell === "fish" && !options.posix && !command.includes("\\") && !path.includes("\\")) {
      const quotedPath = shellQuote(path);
      const sourced = `if eval 'OPENRIG_FISH_ASSIGNMENT_PROBE=1 /bin/sh -c :'; source ${quotedPath}; else; /bin/sh ${quotedPath}; end`;
      if (Buffer.byteLength(sourced, "utf8") <= 512) invocation = sourced;
    }
    if (Buffer.byteLength(invocation, "utf8") > 512) {
      if (options.stageIfLong && commandBytes < 1024) { path = undefined; invocation = command; }
      else return { ok: false, code: "launch_path_too_long", message: "Temporary launch-script path exceeds the safe terminal input bound" };
    }
    let created = false;
    try {
      if (path) {
        await this.fileOps.writeFile(path, `/bin/rm -f -- ${shellQuote(path)} 2>/dev/null || command rm -f -- ${shellQuote(path)} || true\n${options.execInScript ? "exec " : ""}${command}\n`, { mode: 0o600, flag: "wx" });
        created = true;
      }
      options.onInvocation?.(invocation);
      const text = await this.sendText(target, invocation, beforeInput);
      if (!text.ok) return text;
      const enter = await this.sendKeys(target, ["Enter"], beforeInput);
      if (!enter.ok) {
        try { beforeInput?.(); await this.sendKeys(target, ["C-c"], beforeInput); } catch { /* the target changed */ }
        return enter;
      }
      created = false;
      if (path) this.stagedLaunches.set(target, { path, typed: invocation, read: false }); else this.stagedLaunches.delete(target);
      return { ok: true };
    } catch (error) {
      return writeFailure(error);
    } finally {
      if (created && path) await this.fileOps.unlink(path).catch(() => {});
    }
  }

  stagedLaunchUnread(target: string): boolean {
    const staged = this.stagedLaunches.get(target);
    if (!staged || staged.read) return false;
    try { if (statSync(staged.path).isFile()) return true; } catch { /* read by the shell, or unreadable */ }
    staged.read = true;
    return false;
  }

  stagedLaunchTypedLine(target: string): string | undefined {
    return this.stagedLaunches.get(target)?.typed;
  }

  async sendKeys(target: string, keys: string[], beforeInput?: () => void, options?: { beforeKeys?: (pane: string) => Promise<void> }): Promise<TmuxResult> {
    return this.guardedInput(target, async (pane, beforeWrite) => {
      const identity = this.freshManaged.get(target)?.nodeId ?? target;
      const submit = keys.some(key => key === "Enter" || key === "C-m");
      if (options?.beforeKeys) await options.beforeKeys(pane);
      if (this.deliveryGuard?.needsInputCheck(identity)) await this.deliveryGuard.beforeInput(identity, submit);
      beforeWrite(); beforeInput?.();
      const result = await this.sendKeysUnchecked(pane, keys);
      if (result.ok && submit) this.deliveryGuard?.noteSubmitted(identity);
      return result;
    }, false, "keys");
  }

  private async sendKeysUnchecked(target: string, keys: string[]): Promise<TmuxResult> {
    const record = await this.writable(target);
    if ("ok" in record) return record;
    try {
      if (await this.isPaneDead(record.blockId)) return fail("pane_dead", `The seat's process in "${record.session}" has exited; no key was sent.`);
      for (const key of keys) {
        const input = rexKey(key);
        if (!input) continue;
        if ("event" in input) {
          await this.request("block.event", { session_id: record.sessionId, block_id: record.blockId, event: { type: "key", payload: input.event } });
        } else {
          await this.block(record, "write", { data: input.text });
        }
      }
      return { ok: true };
    } catch (error) { return writeFailure(error); }
  }

  /** R1 for a secret an already-running shell must read (the runner grant): a one-shot 0600 file the shell reads and
   *  deletes. Returns its path, which is all a typed command carries. Never a block's env, a command or the store. */
  async stageShellSecret(_session: string, value: string): Promise<string> {
    const path = pathJoin(tmuxStagingDir(), `openrig-grant-${randomUUID()}`);
    await this.fileOps.writeFile(path, value, { mode: 0o600, flag: "wx" });
    return path;
  }

  // ---- windows: Rex sizes each block, so there is no shared window to pin (gap map, tmux-only items) ----

  async setWindowOption(_target: string, _option: string, _value: string): Promise<TmuxResult> { return unsupported("A window option"); }
  async getWindowLocalOption(_target: string, _option: string): Promise<string | null | undefined> { return undefined; }
  /** Throws `no_windows`, so a capture says why it read the seat at its own size. */
  async readWindow(_target: string, _userOption: string): Promise<{ id: string; userOption: string } | null> {
    throw Object.assign(new Error("A Rex seat has no shared window: Rex sizes each block itself."), { code: "no_windows" });
  }
  async restoreWindowOption(_target: string, _option: string, _value: string | null): Promise<TmuxResult> { return unsupported("A window option"); }

  async resizeWindow(target: string, cols: number, rows: number): Promise<TmuxResult> {
    const record = await this.writable(target);
    if ("ok" in record) return record;
    try { await this.block(record, "resize", { columns: cols, rows }); return { ok: true }; }
    catch (error) { return writeFailure(error); }
  }

  // ---- panes and processes ----

  async respawnRefusal(_target: string): Promise<string | null> {
    return "a Rex seat can't be respawned in place yet (Rex has no respawn that keeps the block, RF-4); stop it and launch it again";
  }

  /** Rex has no respawn that keeps the block (RF-4); a new block would change the seat's pane ID, which callers keep. */
  async respawnPane(_paneTarget: string, _command?: string, _opts?: { cwd?: string; env?: Record<string, string>; processLimitsMode?: ProcessLimitsMode;
    keepLimitOf?: string; groupSeatOf?: string; launchEnv?: Record<string, string>; seatEnvironment?: SeatEnvironmentReconciliation }): Promise<TmuxResult> {
    return unsupported("Respawning a pane in place (Rex has no respawn that keeps the block, RF-4)");
  }

  /** Every Rex seat is created keep-open (`exit.on_completion: false`), which can't be changed afterwards. */
  async setRemainOnExit(_paneTarget: string, on: boolean): Promise<TmuxResult> {
    return on ? { ok: true } : unsupported("Turning remain-on-exit off");
  }
  async getPaneLocalOption(_paneTarget: string, option: string): Promise<string | null | undefined> {
    return option === "remain-on-exit" ? "on" : null;
  }
  async restorePaneOption(_paneTarget: string, option: string, value: string | null): Promise<TmuxResult> {
    return option === "remain-on-exit" && value !== "off" ? { ok: true } : unsupported(`Restoring pane option ${option}`);
  }

  /** Exited, or its block is gone. An unreachable server is not death: a restarting Rex brings its blocks back. */
  async isPaneDead(paneId: string): Promise<boolean> {
    const record = this.resolve(paneId);
    if (!record) return false;
    try {
      return (await this.block({ ...record, blockId: record.blockId }, "process"))["last_exit"] != null;
    } catch (error) {
      return reasonOf(error) === "pane_absent" || reasonOf(error) === "session_absent";
    }
  }

  /** The block's root process, or null; null too for a block restored from a previous server (R2), so nothing reads
   *  or signals the person's shell as the seat's process. */
  async getPanePid(paneId: string): Promise<number | null> {
    const record = this.resolve(paneId);
    if (!record) return null;
    try {
      const proc = await this.block(record, "process");
      const child = proc["child"] as { pid?: number } | null;
      if (typeof child?.pid !== "number" || await this.replaced(record, proc)) return null;
      return child.pid;
    } catch { return null; }
  }

  async getDefaultShell(): Promise<string | null> {
    try { return process.env.SHELL || userInfo().shell || null; } catch { return process.env.SHELL || null; }
  }

  async getPaneCommand(paneId: string): Promise<string | null> {
    const record = this.resolve(paneId);
    if (!record) return null;
    try {
      const foreground = (await this.block(record, "process"))["foreground"] as { name?: string } | null;
      return foreground?.name || null;
    } catch { return null; }
  }

  /** Rex has no server-side mode that swallows input: selection happens in the client. */
  async isPaneInMode(_paneId: string): Promise<boolean | null> { return false; }
  async cancelPaneMode(_target: string): Promise<TmuxResult> { return { ok: true }; }

  async signalPid(pid: number, signal: "TERM" | "HUP" | "KILL"): Promise<TmuxResult> {
    if (!Number.isInteger(pid) || pid <= 1) return { ok: false, code: "invalid_pid", message: `Refusing to signal pid ${pid}.` };
    try { process.kill(pid, `SIG${signal}`); return { ok: true }; }
    catch (error) { return { ok: false, code: "unknown", message: (error as Error).message }; }
  }

  /** The block's root process, through the guard; never a block restored from a previous server (R2). As in TmuxAdapter,
   *  a standby witness is re-verified before the signal. */
  async signalPaneProcess(paneId: string, signal: "TERM" | "HUP" | "KILL",
    check?: ((pane: string) => Promise<boolean>) | StandbySignalWitness): Promise<TmuxResult> {
    return this.guardedInput(paneId, async (pane, beforeWrite) => {
      const record = await this.writable(pane);
      if ("ok" in record) return record;
      const pid = await this.getPanePid(pane);
      if (pid == null) return { ok: false, code: "pane_pid_unavailable", message: `Could not resolve the pane pid for "${pane}".` };
      const standby = typeof check === "object" ? check : undefined;
      const current = standby ? await this.observeStandbyProcesses(pane) : null;
      if (standby && (!current || current.pid !== pid || pid !== standby.processes.pid || current.startedAt !== standby.processes.startedAt
        || current.rootGroup !== standby.processes.rootGroup
        || (current.group !== standby.processes.group && current.group !== current.rootGroup))) {
        return { ok: false, code: "standby_process_unconfirmed", message: "The selected standby runner could not be re-verified." };
      }
      const changed = standby ? pane !== standby.target.pane || await this.standbyPaneIdentity(standby.target, false) !== standby.identity
        : typeof check === "function" && await check(pane);
      if (changed) return { ok: false, code: "guard_target_changed", message: `Pane "${pane}" is no longer the block it was first read as; nothing was signalled.` };
      if (current && standby?.observations && !standby.observations.includes(current)) standby.observations.push(current);
      try {
        beforeWrite();
        if (current && signal !== "HUP") {
          try { process.kill(-current.group, `SIG${signal}`); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
        }
        if (!current || current.group !== current.rootGroup || signal === "HUP") process.kill(pid, `SIG${signal}`);
        return { ok: true };
      } catch (error) { return { ok: false, code: "unknown", message: (error as Error).message }; }
    });
  }

  async signalPaneRuntime(paneTarget: string, pid: number, signal: "TERM" | "KILL",
    stillThatProcess: (pane: string) => Promise<boolean>, onAttempt?: () => void): Promise<TmuxResult> {
    return this.guardedInput(paneTarget, async (pane, beforeWrite) => {
      const record = await this.writable(pane);
      if ("ok" in record) return record;
      if (!await stillThatProcess(pane)) {
        return { ok: false, code: "process_changed", message: `pid ${pid} is no longer the agent observed in pane ${pane}; nothing was signalled.` };
      }
      beforeWrite();
      onAttempt?.();
      return this.signalPid(pid, signal);
    });
  }

  // Standby census: OS reads around the block's root pid, as TmuxAdapter's.
  async standbyProcessCensus(panePid?: number): ReturnType<typeof readProcessTableCensusNow> {
    const census = await readProcessTableCensusNow();
    if (panePid !== undefined) {
      const children = await readProcessChildrenNow(panePid);
      if (children?.some(pid => !census.rows.some(row => row.pid === pid && row.ppid === panePid))) {
        throw new Error("The pane's child processes could not all be observed.");
      }
    }
    return census;
  }

  async observeStandbyProcesses(paneId: string): Promise<StandbyProcesses | null> {
    const pid = await this.getPanePid(paneId);
    if (pid === null || pid <= 1) return null;
    const census = await this.standbyProcessCensus(pid).catch(() => null);
    const root = census?.rows.find(row => row.pid === pid);
    if (!census || census.permissionHiddenPids.length > 0 || !root || root.state === "Z"
      || !Number.isSafeInteger(root.tpgid) || root.tpgid <= 1) return null;
    const foreground = census.rows.filter(row => row.pgid === root.tpgid && row.state !== "Z");
    if (!foreground.some(row => row.tpgid === root.tpgid)) return null;
    const children = new Map<number, typeof census.rows>();
    for (const row of census.rows) {
      const siblings = children.get(row.ppid);
      if (siblings) siblings.push(row); else children.set(row.ppid, [row]);
    }
    const members = new Map<number, string>();
    const pending = [root, ...foreground];
    for (const row of pending) {
      if (members.has(row.pid)) continue;
      members.set(row.pid, row.startedAt);
      for (const child of children.get(row.pid) ?? []) pending.push(child);
    }
    return { pid, startedAt: root.startedAt, group: root.tpgid, rootGroup: root.pgid, members };
  }

  async standbyProcessesGone(processes: StandbyProcesses): Promise<boolean> {
    const census = await this.standbyProcessCensus().catch(() => null);
    return census !== null && census.permissionHiddenPids.length === 0 && !census.rows.some(row => row.state !== "Z"
      && (row.pgid === processes.group || processes.members.get(row.pid) === row.startedAt
        || (row.pid === processes.pid && row.startedAt === processes.startedAt)));
  }

  // ---- process limits (#3253): a Rex seat gets no seat scope yet, so a limit is never applied ----

  private limitsProblem(nodeId: string): SeatProcessLimitsProblem | null {
    let limits: SeatProcessLimits | undefined;
    try { limits = this.seatProcessLimits?.(nodeId); }
    catch (error) { return { kind: "invalid", reason: (error as Error).message }; }
    if (!limits || (limits.tasksMax === undefined && limits.memoryMax === undefined)) return null;
    return { kind: "unsupported", reason: "a Rex seat has no seat scope yet", requested: { ...limits } };
  }

  seatProcessLimitsSet(nodeId: string): boolean {
    try {
      const limits = this.seatProcessLimits?.(nodeId);
      return !!limits && (limits.tasksMax !== undefined || limits.memoryMax !== undefined);
    } catch { return true; }
  }

  async seatProcessLimitsNotApplied(nodeId: string, _paneTarget: string): Promise<SeatProcessLimitsNotice | null> {
    const problem = this.limitsProblem(nodeId);
    return problem ? notAppliedNotice(problem) : null;
  }

  async seatProcessLimitsRecoveryPlan(nodeId: string): Promise<SeatProcessLimitsNotice | null> {
    const problem = this.limitsProblem(nodeId);
    return problem ? notAppliedNotice(problem) : null;
  }

  async seatProcessLimitsKeepPlan(nodeId: string, _paneTarget: string):
    Promise<{ keep: true } | { keep: false; notice: SeatProcessLimitsNotice } | null> {
    const problem = this.limitsProblem(nodeId);
    return problem ? { keep: false, notice: notAppliedNotice(problem) } : null;
  }

  async readSeatProcessLimits(_paneTarget: string, requested: SeatProcessLimits, _nodeId?: string): Promise<SeatProcessLimitsReport> {
    return { state: "unsupported", requested, reason: "a Rex seat has no seat scope yet" };
  }

  // ---- environment and options: kept in the seat's record (Rex has neither; gap map point 4) ----

  private envRecord(session: string): RexSeatRecord {
    const record = this.store.get(session);
    if (!record) throw new Error("Cannot read the session's launch environment.");
    return record;
  }

  async getSessionEnv(session: string, key: string): Promise<string | undefined> {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) throw new Error("Invalid session environment key.");
    return this.envRecord(session).env[key];
  }

  /** R1: a credential or runner grant is refused, never stored. A running block's process can't be changed; the value
   *  is for the seat's next launch, as tmux's session environment is. */
  async setSessionEnv(session: string, key: string, value: string): Promise<void> {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) throw new Error("Invalid session environment key.");
    if (isTmuxCredentialEnvKey(key)) throw new Error(`${key} is a secret; a Rex seat never stores it (use the staged file).`);
    const record = this.envRecord(session);
    this.store.put({ ...record, env: { ...record.env, [key]: value } });
  }

  async unsetSessionEnv(session: string, key: string, opts?: { beforeWrite?: () => void }): Promise<void> {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) throw new Error("Invalid session environment key.");
    const record = this.envRecord(session);
    opts?.beforeWrite?.();
    const { [key]: _removed, ...env } = record.env;
    this.store.put({ ...record, env });
  }

  async hasSessionEnv(sessionName: string, varName: string): Promise<boolean | null> {
    const env = this.store.get(sessionName)?.env;
    return env ? (env[varName]?.trim().length ?? 0) > 0 : null;
  }

  async hasSessionEnvBatch(sessionName: string, varNames: readonly string[]): Promise<Record<string, boolean | null>> {
    const env = this.store.get(sessionName)?.env;
    return Object.fromEntries(varNames.map(name => [name, env ? (env[name]?.trim().length ?? 0) > 0 : null]));
  }

  async differingSessionEnv(sessionName: string, running: Readonly<Record<string, string>>): Promise<string[] | null> {
    const env = this.store.get(sessionName)?.env;
    if (!env) return null;
    return Object.entries(running).filter(([key, value]) => key !== "CLAUDE_CONFIG_DIR" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)
      && env[key] !== value).map(([key]) => key).sort();
  }

  async setSessionOption(sessionName: string, key: string, value: string): Promise<TmuxResult> {
    const record = this.store.get(sessionName);
    if (!record) return fail("session_not_found", `No Rex seat is recorded for "${sessionName}".`, "session_absent");
    this.store.put({ ...record, options: { ...record.options, [key]: value } });
    return { ok: true };
  }

  // ---- transcripts and activity: gaps (RF-2, RF-3) ----

  async startPipePane(_sessionName: string, _outputPath: string): Promise<TmuxResult> {
    return unsupported("Piping a pane's output to a file (RF-2)");
  }
  async stopPipePane(_sessionName: string): Promise<TmuxResult> {
    return unsupported("Piping a pane's output to a file (RF-2)");
  }
  /** Null: "read each target the per-target way" (RF-3). */
  async readAllSessionWindows(): Promise<Map<string, { activity: number; size: string }> | null> { return null; }
  async readAllSessionWindowActivity(): Promise<Map<string, number> | null> { return null; }
  /** OpenRig's own seats, keyed by block id (their pane), as tmux lists panes: a live seat with its pid and `dead: false`,
   *  an exited one with `dead: true`. A seat that may not be ours any more (replaced, R2) or can't be read is left out,
   *  so the caller falls back to its per-pane read. Null when the server can't be read, so a merged listing reads
   *  unknown, not empty. Cost: 2 + one Rex call per seat, and one ps per live seat (the reconciler polls this). */
  async readAllPaneProcesses(): Promise<Map<string, { pid: number | null; command: string | null; dead?: boolean }> | null> {
    let sessions: Array<{ session_id?: string; label?: string }>, instance: unknown;
    try {
      const [list, status] = await Promise.all([this.request("session.list"), this.request("server.status")]);
      sessions = (list["sessions"] ?? []) as typeof sessions;
      instance = status["instance_id"];
    } catch { return null; }
    const records = sessions.flatMap(s => {
      const record = s.label ? this.store.get(s.label) : undefined;
      return record && record.sessionId === s.session_id && record.instanceId === instance ? [record] : [];
    });
    type Row = [string, { pid: number | null; command: string | null; dead: boolean }];
    const rows = await Promise.all(records.map(async (record): Promise<Row[]> => {
      try {
        const proc = await this.block(record, "process");
        const command = (proc["foreground"] as { name?: string } | null)?.name || null;
        if (proc["last_exit"] != null) return [[record.blockId, { pid: null, command, dead: true }]];
        const pid = (proc["child"] as { pid?: unknown } | null)?.pid;
        if (pid !== record.rootPid || await this.processStart(record.rootPid) !== record.rootStart) return [];
        return [[record.blockId, { pid: record.rootPid, command, dead: false }]];
      } catch { return []; }
    }));
    return new Map(rows.flat());
  }
  /** Null: "no signal", never "idle" (RF-3). */
  async readPaneLastActivity(_paneId: string): Promise<number | null> { return null; }

  // ---- capture ----

  /** One `format` read, paged when it is over one reply: the last `tailBytes` of it, or all of it. */
  /** `whole`: the text is the block's entire result, not a tail of it. */
  private async format(record: RexSeatRecord, args: Record<string, unknown>, tailBytes = Infinity): Promise<{ text: string; whole: boolean }> {
    const first = await this.block(record, "format", { ...args, max_bytes: PAGE_BYTES });
    const id = first["id"];
    return readPaged(first, offset => this.block(record, "blob_read", { id, offset, max_bytes: PAGE_BYTES }), tailBytes);
  }

  /** The block's physical rows (scrollback then screen) from one vt snapshot, with the cursor and screen size. */
  private async snapshot(record: RexSeatRecord, tailRows?: number): Promise<{ rows: string[]; cursor: TmuxCursorPosition } | null> {
    const size = await this.block(record, "size");
    const width = Number(size["columns"]), height = Number(size["rows"]);
    if (!(width >= 1 && height >= 1)) return null;
    const want = (tailRows ?? 0) + height;
    let tail = tailRows === undefined ? Infinity : Math.max(64 * 1024, want * width * 8);
    for (;;) {
      const { text: vt, whole } = await this.format(record, { format: "vt", extra_cursor: true }, tail);
      const cursorAt = vt.lastIndexOf("\x1b[");
      const cursor = /^\x1b\[(\d+);(\d+)H$/.exec(vt.slice(cursorAt));
      if (!cursor) return null;
      // Rex skips blank cells with cursor-forward (ESC[nC); tmux writes them as spaces, and readers match on them.
      const rows = vt.slice(0, cursorAt).split("\r\n").map(row => row.replace(CURSOR_FORWARD, (_, n: string) => " ".repeat(Number(n || 1))));
      // A block with fewer rows than wanted came back whole: a larger tail would read the same bytes again.
      if (rows.length >= want || whole) {
        return { rows, cursor: { x: Number(cursor[2]) - 1, y: Number(cursor[1]) - 1, width, height } };
      }
      tail = tail * 8 >= 64 * 1024 * 1024 ? Infinity : tail * 8;
    }
  }

  async capturePaneHistory(paneTarget: string): Promise<string | null> {
    const record = this.resolve(paneTarget);
    if (!record) return null;
    try { return (await this.format(record, { format: "text", unwrap: true })).text; } catch { return null; }
  }

  /** `all` is the whole text with wrapped lines joined; `history` drops its last screen-height lines. shortcut: joined
   *  lines can make that cut a few lines early; exact once Rex reports the history size with the text (RF-1). */
  async capturePaneHistoryParts(paneTarget: string): Promise<{ history: string; all: string } | null> {
    const record = this.resolve(paneTarget);
    if (!record) return null;
    try {
      const [{ text: all }, size] = await Promise.all([this.format(record, { format: "text", unwrap: true }), this.block(record, "size")]);
      const lines = all.split("\n");
      const history = lines.slice(0, Math.max(0, lines.length - Number(size["rows"]))).join("\n");
      return { history, all };
    } catch { return null; }
  }

  async capturePaneContent(paneId: string, lines: number = 20, opts?: { escapeSequences?: boolean; joinWrappedLines?: boolean }): Promise<string | null> {
    const record = this.resolve(paneId);
    if (!record) return null;
    try {
      if (opts?.joinWrappedLines && !opts.escapeSequences) {
        const size = await this.block(record, "size");
        const { text } = await this.format(record, { format: "text", unwrap: true }, Math.max(64 * 1024, (lines + Number(size["rows"])) * Number(size["columns"]) * 8));
        const kept = text.split("\n").slice(-(lines + Number(size["rows"])));
        const out = kept.join("\n").replace(/\n*$/, "");
        return out ? `${out}\n` : null;
      }
      const shot = await this.snapshot(record, lines);
      if (!shot) return null;
      const rows = shot.rows.slice(-(lines + shot.cursor.height)).map(row => opts?.escapeSequences ? row : plain(row));
      const out = rows.join("\n");
      return out.trim() ? `${out}\n` : null;
    } catch { return null; }
  }

  /** The visible screen only (no scrollback): the last screen-height rows of one snapshot. */
  async capturePaneScreen(paneId: string, opts?: { escapeSequences?: boolean; joinWrappedLines?: boolean }): Promise<string | null> {
    const record = this.resolve(paneId);
    if (!record) return null;
    try {
      const shot = await this.snapshot(record, 0);
      if (!shot) return null;
      const out = shot.rows.slice(-shot.cursor.height).map(row => opts?.escapeSequences ? row : plain(row)).join("\n");
      return out.trim() ? `${out}\n` : null;
    } catch { return null; }
  }

  /** Screen and cursor come from one vt snapshot, so the cursor can't move between them. */
  async captureComposerSnapshot(paneId: string): Promise<ComposerSnapshot | null> {
    const record = this.resolve(paneId);
    if (!record) return null;
    try {
      const shot = await this.snapshot(record, 0);
      if (!shot) return null;
      return { screen: `${shot.rows.slice(-shot.cursor.height).join("\n")}\n`, cursor: shot.cursor, inMode: false };
    } catch { return null; }
  }

  async getPaneCursorPosition(paneId: string): Promise<TmuxCursorPosition | null> {
    const record = this.resolve(paneId);
    if (!record) return null;
    try { return (await this.snapshot(record, 0))?.cursor ?? null; } catch { return null; }
  }

  async capturePanesContent(targets: string[], lines: number = 20, now: () => Date = () => new Date()): Promise<Map<string, PaneCapture> | null> {
    const out = new Map<string, PaneCapture>();
    const unique = [...new Set(targets)];
    let unreachable = false;
    for (let i = 0; i < unique.length; i += CAPTURE_BATCH) {
      await Promise.all(unique.slice(i, i + CAPTURE_BATCH).map(async target => {
        const record = this.store.get(target);
        if (!record) { out.set(target, { text: null, capturedAt: now(), missing: true }); return; }
        try {
          const proc = await this.block(record, "process");
          const text = await this.capturePaneContent(record.blockId, lines);
          const pid = (proc["child"] as { pid?: number } | null)?.pid;
          out.set(target, { text, capturedAt: now(), ...(typeof pid === "number" ? { pane: { id: record.blockId, pid } } : {}) });
        } catch (error) {
          const reason = reasonOf(error);
          if (reason === "server_unreachable") unreachable = true;
          else if (reason === "session_absent") out.set(target, { text: null, capturedAt: now(), missing: true });
          // anything else: left out, so the caller reads it per target
        }
      }));
    }
    return unreachable && out.size === 0 ? null : out;
  }
}
