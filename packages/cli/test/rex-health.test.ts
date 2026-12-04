import { describe, expect, it } from "vitest";
import { checkRex, findRexBinary } from "../src/rex-health.js";

const APP = "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex";

const deps = (over: { exists?: string[]; onPath?: string; whoami?: string | Error }) => {
  const calls: string[] = [];
  return {
    calls,
    env: { HOME: "/home/p" },
    exists: (p: string) => (over.exists ?? []).includes(p),
    exec: (cmd: string) => {
      calls.push(cmd);
      if (cmd === "command -v rex") { if (over.onPath) return over.onPath; throw new Error("not found"); }
      if (over.whoami instanceof Error) throw over.whoami;
      return over.whoami ?? "{}";
    },
  };
};

describe("rex-health", () => {
  it("finds rex on PATH before the app bundle, and in the app when it isn't on PATH", () => {
    expect(findRexBinary(deps({ onPath: "/usr/local/bin/rex", exists: [APP] }))).toBe("/usr/local/bin/rex");
    expect(findRexBinary(deps({ exists: [APP] }))).toBe(APP);
    expect(findRexBinary(deps({}))).toBeNull();
  });

  it("fails with a way back to tmux when Rex isn't installed", () => {
    const check = checkRex(deps({}));
    expect(check).toMatchObject({ name: "rex", status: "fail", message: "Rex not found." });
    expect(check.fix).toContain("terminal.multiplexer tmux");
  });

  it("passes with the default server it reached, asking read-only and never starting a server", () => {
    const d = deps({ exists: [APP], whoami: JSON.stringify({ endpoint: "unix:///x/server.sock", rex_version: "1.0.1" }) });
    expect(checkRex(d)).toEqual({ name: "rex", status: "pass", message: "Rex 1.0.1, server unix:///x/server.sock" });
    expect(d.calls.at(-1)).toContain("--autostart=false whoami --json");
  });

  it("fails when the default server doesn't answer", () => {
    const check = checkRex(deps({ exists: [APP], whoami: new Error("exit 4: server unreachable") }));
    expect(check).toMatchObject({ status: "fail", message: "Rex's default server isn't answering." });
    expect(check.reason).toContain("server unreachable");
  });
});
