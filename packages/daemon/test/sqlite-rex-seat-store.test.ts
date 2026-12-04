import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteRexSeatStore } from "../src/adapters/sqlite-rex-seat-store.js";
import type { RexSeatRecord } from "../src/adapters/rex-seat-store.js";

const record = (over: Partial<RexSeatRecord> = {}): RexSeatRecord => ({
  session: "dev-impl@my-rig", sessionId: "session:1", blockId: "block:1", instanceId: "inst-1",
  rootPid: 4242, rootStart: "Fri Dec  4 16:00:00 2026", env: { OPENRIG_NODE_ID: "n1" }, options: { "@rigged_node_id": "n1" },
  ...over,
});

const fresh = () => { const db = createDb(); migrate(db, ALL_MIGRATIONS); return { db, store: new SqliteRexSeatStore(db) }; };

describe("SqliteRexSeatStore", () => {
  it("keeps a seat's Rex identity, found by session or by block", () => {
    const { store } = fresh();
    store.put(record());
    expect(store.get("dev-impl@my-rig")).toEqual(record());
    expect(store.byBlock("block:1")).toEqual(record());
    expect(store.get("dev-impl@my-rig2")).toBeUndefined();
  });

  it("replaces the record for the same session, as a relaunch does", () => {
    const { store } = fresh();
    store.put(record());
    store.put(record({ blockId: "block:2", rootPid: 99, instanceId: "inst-2" }));
    expect(store.get("dev-impl@my-rig")).toMatchObject({ blockId: "block:2", rootPid: 99, instanceId: "inst-2" });
    expect(store.byBlock("block:1")).toBeUndefined();
  });

  it("refuses one block for two seats, and forgets a deleted seat", () => {
    const { store } = fresh();
    store.put(record());
    expect(() => store.put(record({ session: "other@my-rig" }))).toThrow(/UNIQUE/);
    store.delete("dev-impl@my-rig");
    expect(store.get("dev-impl@my-rig")).toBeUndefined();
  });

  it("survives a new store on the same database, as after a daemon restart", () => {
    const { db, store } = fresh();
    store.put(record());
    expect(new SqliteRexSeatStore(db).get("dev-impl@my-rig")).toEqual(record());
  });
});
