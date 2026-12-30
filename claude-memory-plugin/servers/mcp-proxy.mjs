#!/usr/bin/env node
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  buildMcpUpstreamEnv,
  resolveUpstreamPluginRoot,
} from "../lib/adapter-utils.mjs";

const upstreamRoot = resolveUpstreamPluginRoot();
const upstreamProxy = join(upstreamRoot, "servers", "mcp-proxy.mjs");

// Run the upstream MCP proxy in-process so each session keeps one Node process
// instead of keeping an idle wrapper process alive alongside the proxy.
Object.assign(process.env, buildMcpUpstreamEnv(process.env));
process.argv[1] = upstreamProxy;

await import(pathToFileURL(upstreamProxy).href);
