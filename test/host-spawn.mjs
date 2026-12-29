import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { spawn as nodeSpawn } from "node:child_process";
import manifest from "../manifest.json" with { type: "json" };

export function createHostSpawn() {
  return async function hostSpawn(program, options = {}) {
    const grant = manifest.host.processes.find((item) => item.id === program);
    assert.ok(grant, `Undeclared process ${program}`);
    const child = nodeSpawn(grant.program, [...grant.args, ...(options.args || [])], {
      cwd: options.cwd === "~" ? process.env.HOME || tmpdir() : options.cwd,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", ...(options.env || {}) },
    });
    // A child that rejects its args can exit before stdin is written; the real host reports that as a failed write, not a crash.
    child.stdin.on("error", (err) => {
      if (err.code !== "EPIPE") throw err;
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => options.onStdout?.(d));
    child.stderr.on("data", (d) => options.onStderr?.(d));
    const exited = new Promise((resolve) => child.on("close", (code) => resolve(code)));
    return {
      async write(data) {
        child.stdin.write(data);
      },
      async end(data) {
        if (data) child.stdin.write(data);
        child.stdin.end();
      },
      async kill() {
        child.kill("SIGKILL");
      },
      exited,
    };
  };
}
