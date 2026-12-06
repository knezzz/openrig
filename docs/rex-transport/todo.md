# Rex transport: later

Not filed anywhere yet. The person asked to keep these here for now (2026-12-05).

## Ask Rex for a persistent call mode

Each Rex call starts one `rex` CLI process (`rex --autostart=false -S <server> api call …`). That costs about 1.3 s
per `rig discover` with Rex seats, after ca978315e cut it from about 2 s. A mode where one process answers many
calls (like `rex api serve` over stdio) would remove the spawn per call. Nothing breaks without it.

## Upstream: `rig destroy` can stop another home's daemon

`rig destroy` acts on the daemon at the configured port (`daemon.port`, 7433 by default). It does not check that the
daemon listening there belongs to the home being destroyed. A destroy of a scratch `OPENRIG_HOME` that doesn't set
its own port can send SIGTERM to the live daemon. To file on mvschwarz/openrig only when the person says so.

## Harness: `prepareHermeticEnv` outside vitest

Outside vitest, the scenario harness's `prepareHermeticEnv` keeps the calling seat's live environment (database path,
token, identity). A scratch daemon started from a seat must scrub its env by hand until this is fixed.
