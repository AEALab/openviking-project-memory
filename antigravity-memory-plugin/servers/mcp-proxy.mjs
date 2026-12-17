#!/usr/bin/env node
import { spawn } from "node:child_process";
import { join } from "node:path";
import {
  buildUpstreamEnv,
  resolveUpstreamPluginRoot,
} from "../lib/adapter-utils.mjs";

const upstreamRoot = resolveUpstreamPluginRoot();
const upstreamProxy = join(upstreamRoot, "servers", "mcp-proxy.mjs");

// Spawn upstream proxy directly inheriting stdio and the exact workspace cwd.
const child = spawn(process.execPath, [upstreamProxy, ...process.argv.slice(2)], {
  cwd: process.cwd(),
  env: buildUpstreamEnv(process.env),
  stdio: "inherit",
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    try {
      child.kill(signal);
    } catch { /* ignore */ }
  });
}

child.on("error", (error) => {
  process.stderr.write(`openviking-memory mcp-proxy launcher error: ${error.message}\n`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
