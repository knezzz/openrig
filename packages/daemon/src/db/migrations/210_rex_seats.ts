import type { Migration } from "../migrate.js";

/** What OpenRig remembers about each seat it placed in Rex (adapters/rex-seat-store.ts): Rex labels aren't unique, a
 *  restored server brings the same IDs back with another process (the root pid and its start time tell them apart),
 *  and Rex has no session environment or options. Never a secret: the adapter refuses credential and grant keys. */
export const rexSeatsSchema: Migration = {
  name: "210_rex_seats.sql",
  sql: `
    CREATE TABLE IF NOT EXISTS rex_seats (
      session TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      block_id TEXT NOT NULL UNIQUE,
      instance_id TEXT NOT NULL,
      root_pid INTEGER NOT NULL,
      root_start TEXT NOT NULL,
      env TEXT NOT NULL DEFAULT '{}',
      options TEXT NOT NULL DEFAULT '{}',
      server TEXT
    );
  `,
};
