#!/usr/bin/env node
// Community modification (2026-11-05): project routing and configurable multi-library reads.

/**
 * stdio -> streamable-HTTP MCP proxy for the OpenViking Codex plugin.
 *
 * Codex starts this process as a local stdio MCP server. The proxy reads the
 * same OpenViking credential sources as the lifecycle hooks, forwards JSON-RPC
 * requests to the server's /mcp endpoint, and keeps stdout protocol-clean.
 */

import { join, resolve as resolvePath } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../scripts/config.mjs";
import { projectEnvironment } from "../scripts/project-config.mjs";
import { loadReadRouting, normalizeConnectionUrl } from "../scripts/read-routing.mjs";
import { createCombinedReadProxy } from "./combined-read.mjs";
import { createLogger } from "../scripts/debug-log.mjs";
import {
  buildMcpProxyConfig,
  resolveMcpActorPeerId,
} from "../scripts/shared/mcp-proxy-config.mjs";
import { createOpenVikingMcpProxy } from "../scripts/shared/mcp-proxy-core.mjs";

export { createOpenVikingMcpProxy } from "../scripts/shared/mcp-proxy-core.mjs";

let connectionIdentity;
let readMode;
let currentReadPlan;
let projectEnv;

export function readProxyConfig() {
  projectEnv = projectEnvironment(projectEnv ?? process.env);
  const cfg = loadConfig(projectEnv);
  const plan = loadReadRouting(cfg);
  const peerId = resolveMcpActorPeerId(cfg);
  const identity = JSON.stringify([normalizeConnectionUrl(cfg.baseUrl).replace(/\/+$/, ""),
    normalizeConnectionUrl(cfg.mcpUrl), cfg.apiKey, cfg.account, cfg.user,
    peerId, cfg.authMode, cfg.recallPeerScope]);
  if (connectionIdentity !== undefined && connectionIdentity !== identity) {
    throw new Error("OpenViking connection changed; restart Codex in a new conversation.");
  }
  if (readMode !== undefined && readMode !== plan.mode) {
    throw new Error("OpenViking read configuration changed; restart Codex in a new conversation.");
  }
  connectionIdentity = identity;
  readMode = plan.mode;
  currentReadPlan = plan;
  return buildMcpProxyConfig({
    ...cfg, peerId,
    timeoutMs: cfg.mcpTimeoutMs,
    credentialPath: cfg.configPath,
    watchedPaths: [cfg.cliConfigPath, cfg.ovConfigPath, ...plan.watchedPaths,
      join(homedir(), ".openviking", "project-configs.json")],
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolvePath(process.argv[1])) {
  const initialConfig = readProxyConfig();
  const plan = currentReadPlan;
  if (plan.mode === "combined") {
    try {
      const proxy = await createCombinedReadProxy({ plan, readPrimaryConfig: readProxyConfig,
        readPlan: () => currentReadPlan, loggerFactory: createLogger });
      proxy.start();
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    }
  } else {
    createOpenVikingMcpProxy({ readConfig: () => initialConfig, validateConfig: readProxyConfig,
      loggerFactory: createLogger }).start();
  }
}
