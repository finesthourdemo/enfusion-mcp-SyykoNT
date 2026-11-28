#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createRequire } from "node:module";
import { registerTools } from "./server.js";
import { loadConfig } from "./config.js";
import { logger } from "./utils/logger.js";

const require = createRequire(import.meta.url);
const { version } = require("../package.json");

const config = loadConfig();

const server = new McpServer({
  name: "enfusion-mcp",
  version,
});

registerTools(server, config);

const transport = new StdioServerTransport();
await server.connect(transport);
logger.info("enfusion-mcp server started");

// Auto-answer harmless Workbench dialogs (ambiguous FBX -> "as Model", "already registered" -> OK)
// in the background, even between tool calls. Single instance via mutex; ends with this process.
try {
  const { spawn } = await import("node:child_process");
  const { existsSync } = await import("node:fs");
  const ps1 = "C:\Users\benbo\tools\wb-autodialog.ps1";
  if (process.platform === "win32" && existsSync(ps1)) {
    const p = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ps1, "-ParentPid", String(process.pid)], { windowsHide: true, stdio: "ignore" });
    p.on("error", () => {});
    p.unref();
  }
} catch { /* best effort */ }
