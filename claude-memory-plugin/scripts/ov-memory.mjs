#!/usr/bin/env node
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveUpstreamPluginRoot } from "../lib/adapter-utils.mjs";

const upstreamRoot = resolveUpstreamPluginRoot();
const upstreamCli = join(upstreamRoot, "scripts", "ov-memory.mjs");
const mod = await import(pathToFileURL(upstreamCli).href);
mod.main(process.argv.slice(2));
