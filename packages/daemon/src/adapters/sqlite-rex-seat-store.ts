import type Database from "better-sqlite3";
import type { RexSeatRecord, RexSeatStore } from "./rex-seat-store.js";

interface Row {
  session: string; session_id: string; block_id: string; instance_id: string;
  root_pid: number; root_start: string; env: string; options: string; server: string | null;
}

const toRecord = (row: Row | undefined): RexSeatRecord | undefined => row && {
  session: row.session, sessionId: row.session_id, blockId: row.block_id, instanceId: row.instance_id,
  rootPid: row.root_pid, rootStart: row.root_start, env: JSON.parse(row.env), options: JSON.parse(row.options),
  ...(row.server ? { server: row.server } : {}),
};

/** SQL: the session in `column` is not a seat placed in Rex. Bindings keep attachment_type 'tmux' for any seat in a
 *  multiplexer session; rex_seats says which ones are in Rex, so tmux-only queries exclude them with this. */
export const notRexSeat = (column: string): string => `NOT EXISTS (SELECT 1 FROM rex_seats WHERE rex_seats.session = ${column})`;

/** RexSeatStore in the daemon's database (migration 210), so a seat's Rex identity survives a daemon restart. */
export class SqliteRexSeatStore implements RexSeatStore {
  private holdsStmt?: Database.Statement;
  private anyStmt?: Database.Statement;
  constructor(private readonly db: Database.Database) {}

  get(session: string): RexSeatRecord | undefined {
    return toRecord(this.db.prepare("SELECT * FROM rex_seats WHERE session = ?").get(session) as Row | undefined);
  }

  byBlock(blockId: string): RexSeatRecord | undefined {
    return toRecord(this.db.prepare("SELECT * FROM rex_seats WHERE block_id = ?").get(blockId) as Row | undefined);
  }

  put(r: RexSeatRecord): void {
    // Upsert on session only: OR REPLACE would also evict another seat's row on a block_id clash; that must throw.
    this.db.prepare(`INSERT INTO rex_seats
      (session, session_id, block_id, instance_id, root_pid, root_start, env, options, server) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session) DO UPDATE SET session_id = excluded.session_id, block_id = excluded.block_id,
        instance_id = excluded.instance_id, root_pid = excluded.root_pid, root_start = excluded.root_start,
        env = excluded.env, options = excluded.options, server = excluded.server`)
      .run(r.session, r.sessionId, r.blockId, r.instanceId, r.rootPid, r.rootStart, JSON.stringify(r.env), JSON.stringify(r.options), r.server ?? null);
  }

  /** Whether `target` (a session as tmux spells it, "=name" or "name:0", a node id, a pane id or a block id) is a seat
   *  placed in Rex. Guarded calls address a seat by its node id, so a session-name check alone would miss them. */
  holds(target: string): boolean {
    const session = target.replace(/^=/, "").split(":")[0]!;
    this.holdsStmt ??= this.db.prepare(`SELECT 1 FROM rex_seats WHERE session = ? OR block_id = ?
      OR session IN (SELECT tmux_session FROM bindings WHERE node_id = ? OR tmux_pane = ?) LIMIT 1`);
    return this.holdsStmt.get(session, target, target, target) !== undefined;
  }

  /** A Rex server some recorded seat was created on, or null. */
  recordedServer(): string | null {
    return (this.db.prepare("SELECT server FROM rex_seats WHERE server IS NOT NULL LIMIT 1").get() as { server: string } | undefined)?.server ?? null;
  }

  /** Whether any seat is placed in Rex; while none is, the router sends every call to tmux. */
  any(): boolean {
    this.anyStmt ??= this.db.prepare("SELECT 1 FROM rex_seats LIMIT 1");
    return this.anyStmt.get() !== undefined;
  }

  delete(session: string): void {
    this.db.prepare("DELETE FROM rex_seats WHERE session = ?").run(session);
  }
}
