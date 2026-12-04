import type { Migration } from "../migrate.js";

/** The Rex server each seat was created on (R3), so the daemon still names it when `rex whoami` can't answer, and
 *  `rig destroy` closes the seat there. A column of its own: databases that already ran 210 get it too. */
export const rexSeatsServer: Migration = {
  name: "211_rex_seats_server.sql",
  sql: `ALTER TABLE rex_seats ADD COLUMN server TEXT;`,
};
