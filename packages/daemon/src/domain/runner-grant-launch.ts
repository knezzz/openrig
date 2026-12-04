import type Database from "better-sqlite3";
import { rm } from "node:fs/promises";
import { shellQuote } from "../adapters/shell-quote.js";
import type { NodeBinding } from "./runtime-adapter.js";
import { ActivityGrantStore } from "./activity-grants.js";
import { SessionRegistry } from "./session-registry.js";
import type { SeatMultiplexer } from "../adapters/multiplexer.js";

export interface RunnerGrantLaunch {
  readonly grantId: string;
  readonly generation: string;
  wrap(command: string): string;
  dispatched(): void;
  finish(ok: boolean): Promise<void>;
}
export type RunnerGrantIssuer = (binding: NodeBinding, runtime: string, runId: string, runner: number) => Promise<RunnerGrantLaunch>;

/** A multiplexer with no private environment channel (Rex, gap-map R1) stages a secret for a seat's running shell as a
 *  one-shot 0600 file instead, and returns its path; null means the seat keeps tmux's environment channel (a router
 *  answers per seat). */
export interface ShellSecretStager { stageShellSecret(session: string, value: string): Promise<string | null> }

/** Shared by actual Pi/community launch owners. The token crosses only tmux's private environment channel, or, on a
 * multiplexer that stages secrets as files, a one-shot 0600 file; the typed command carries an unpredictable environment
 * KEY or file path, never the value. The runner's shell consumes and removes it before exec. Neither a failed await nor
 * a later readiness result may revoke a successor. */
export function runnerGrantIssuer(db: Database.Database,
  tmux: Pick<SeatMultiplexer, "getPanePid" | "setSessionEnv" | "unsetSessionEnv"> & Partial<ShellSecretStager>): RunnerGrantIssuer {
  return async (binding, runtime, runId, runner) => {
    const session = binding.tmuxSession, pane = binding.tmuxPane;
    if (!session || !pane) throw new Error("Runner authority needs a concrete launch pane.");
    // sendShellCommand stages the payload through /bin/sh for non-POSIX pane shells too.
    // The private bootstrap itself names /bin/sh; it must not narrow the existing parent-shell support.
    const panePid = await tmux.getPanePid(pane);
    if (!panePid) throw new Error("Runner authority needs a concrete launch process.");
    const registry = new SessionRegistry(db), grants = new ActivityGrantStore(db);
    const predecessorGeneration = registry.currentOccupantTenure(binding.nodeId)?.generationUuid;
    const generation = binding.launchGeneration ?? predecessorGeneration;
    if (!generation) throw new Error("Runner authority needs the reserved launch generation.");
    const row = db.prepare("SELECT id FROM sessions WHERE node_id=? AND session_name=? ORDER BY id DESC LIMIT 1")
      .get(binding.nodeId, session) as { id: string } | undefined;
    // An explicitly staged successor has no managed row until cutover.
    const grant = grants.issue({ nodeId: binding.nodeId, generation, issuedBy: "runner-launch",
      run: { runId, ...(registry.currentOccupantTenure(binding.nodeId)?.generationUuid === generation && row ? { sessionId: row.id } : {}),
        binding: { runtime, runner, pane, panePid } } });
    const key = `OPENRIG_RUN_GRANT_${grant.grantId.replace(/[^A-Za-z0-9]/g, "_").toUpperCase()}`;
    let file: string | undefined;
    try {
      file = (await tmux.stageShellSecret?.(session, grant.token)) ?? undefined;
      if (!file) await tmux.setSessionEnv(session, key, grant.token);
    } catch {
      try { grants.revoke({ grantId: grant.grantId }, "credential_distribution_failed"); }
      finally {
        try { if (!file) await tmux.unsetSessionEnv(session, key); } catch { /* private write may have succeeded before failing */ }
      }
      throw new Error("Runner credential distribution failed; no runner started.");
    }
    const exports = `OPENRIG_RUN_ID=${shellQuote(runId)}; OPENRIG_OCCUPANT_GENERATION=${shellQuote(grant.generation)}; `
      + `export OPENRIG_ACTIVITY_HOOK_TOKEN OPENRIG_RUN_ID OPENRIG_OCCUPANT_GENERATION; `;
    const fallback = `printf '%s\\n' 'Run-bound reporting unavailable; using existing install-token reporting.' >&2; `;
    const removeLeftover = async () => {
      if (file) await rm(file, { force: true });
      else await tmux.unsetSessionEnv(session, key);
    };
    return {
      grantId: grant.grantId,
      generation: grant.generation,
      wrap(command) {
        if (file) {
          const path = shellQuote(file);
          // The file is read once and removed before anything else runs; no eval, the token is only data.
          const script = `set +x; unset OPENRIG_RUN_ID; if _openrig_grant=$(cat ${path} 2>/dev/null) && /bin/rm -f ${path} && `
            + `case "$_openrig_grant" in oag_*) true;; *) false;; esac; then OPENRIG_ACTIVITY_HOOK_TOKEN=$_openrig_grant; ${exports}`
            + `else /bin/rm -f ${path} 2>/dev/null || :; ${fallback}fi; unset _openrig_grant; exec ${command}`;
          return `/bin/sh -c ${shellQuote(script)}`;
        }
        const target = shellQuote(`=${session}`);
        // No eval: token text is treated only as data. Disable tracing before reading the private value.
        const script = `set +x; unset OPENRIG_RUN_ID; if _openrig_grant=$(tmux show-environment -t ${target} ${key} 2>/dev/null) && `
          + `case "$_openrig_grant" in ${key}=oag_*) true;; *) false;; esac && tmux set-environment -t ${target} -r ${key} 2>/dev/null; then `
          + `OPENRIG_ACTIVITY_HOOK_TOKEN=\${_openrig_grant#*=}; OPENRIG_RUN_ID=${shellQuote(runId)}; OPENRIG_OCCUPANT_GENERATION=${shellQuote(grant.generation)}; `
          + `export OPENRIG_ACTIVITY_HOOK_TOKEN OPENRIG_RUN_ID OPENRIG_OCCUPANT_GENERATION; `
          + `else tmux set-environment -t ${target} -r ${key} 2>/dev/null || :; printf '%s\\n' 'Run-bound reporting unavailable; using existing install-token reporting.' >&2; fi; `
          + `unset _openrig_grant; exec ${command}`;
        return `/bin/sh -c ${shellQuote(script)}`;
      },
      dispatched() {
        const currentGeneration = registry.currentOccupantTenure(binding.nodeId)?.generationUuid;
        if (currentGeneration !== predecessorGeneration && currentGeneration !== generation) {
          throw new Error("Runner launch selection changed during dispatch; authority was refused.");
        }
        if (!grants.activate(grant.grantId) && registry.isOccupantGenerationRegistered(binding.nodeId, generation)) {
          throw new Error("Runner launch binding changed during dispatch; authority was refused.");
        }
      },
      async finish(ok) {
        // A staged readiness result can arrive after another cutover. It owns only this issued grant.
        try {
          const currentGeneration = ok ? registry.currentOccupantTenure(binding.nodeId)?.generationUuid : undefined;
          if (!ok || (currentGeneration !== predecessorGeneration && currentGeneration !== generation)) {
            grants.revoke({ grantId: grant.grantId }, "launch_failed_or_uncertain");
          }
        } finally {
          // Also retry cleanup when the launch shell continued without the private value.
          try { await removeLeftover(); } catch { /* optional cleanup cannot undo dispatch */ }
        }
      },
    };
  };
}
