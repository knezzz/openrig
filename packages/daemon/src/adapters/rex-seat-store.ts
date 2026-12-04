/**
 * What RexMultiplexer must remember about each seat it created, because Rex itself can't answer it (gap-map.md):
 * - Rex session labels aren't unique, so a seat is found by its stored IDs, never by name;
 * - a restarted Rex server with restore on brings the same session and block IDs back with a new root process (the
 *   person's shell), so the server instance and the root process are part of the seat's identity (R2);
 * - Rex has no session environment or session options, so the seat's non-secret launch metadata lives here.
 *
 * Slice 4 uses MemoryRexSeatStore; slice 5 backs this with a DB table. Calls are synchronous (better-sqlite3).
 *
 * R1: nothing secret is ever stored here. RexMultiplexer refuses credential keys (TMUX_CREDENTIAL_ENV_KEYS) and runner
 * grants (OPENRIG_RUN_GRANT_*) before they reach `env`.
 */
export interface RexSeatRecord {
  /** OpenRig's session name for the seat; unique per store. The Rex label is set to it, but it is display only. */
  readonly session: string;
  /** Rex session ID, `session:<uuid>`. */
  readonly sessionId: string;
  /** The seat's block, `block:<uuid>`; the seat's "pane id" across the seam. Unique per store. */
  readonly blockId: string;
  /** `server.status` `instance_id` when the block was created; a new one means the server restarted (R2). */
  readonly instanceId: string;
  /** The block's root process (`process.child.pid`) at creation. */
  readonly rootPid: number;
  /** That process's start time as the OS reports it (`ps -o lstart=`), so a reused pid doesn't pass for it (R2). */
  readonly rootStart: string;
  /** Non-secret launch metadata in place of tmux's session environment (getSessionEnv/setSessionEnv). */
  readonly env: Readonly<Record<string, string>>;
  /** Session options callers set (`@rigged_*`, claim keys) in place of tmux's session options. */
  readonly options: Readonly<Record<string, string>>;
  /** The Rex server the seat was created on (R3), so it is still named when `rex whoami` can't answer. */
  readonly server?: string;
}

export interface RexSeatStore {
  get(session: string): RexSeatRecord | undefined;
  byBlock(blockId: string): RexSeatRecord | undefined;
  /** Insert, or replace the record with the same `session`. */
  put(record: RexSeatRecord): void;
  delete(session: string): void;
}

export class MemoryRexSeatStore implements RexSeatStore {
  private readonly records = new Map<string, RexSeatRecord>();
  get(session: string): RexSeatRecord | undefined { return this.records.get(session); }
  byBlock(blockId: string): RexSeatRecord | undefined {
    for (const record of this.records.values()) if (record.blockId === blockId) return record;
    return undefined;
  }
  put(record: RexSeatRecord): void { this.records.set(record.session, record); }
  delete(session: string): void { this.records.delete(session); }
}
