#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createRawayanaServer } from "./server.js";

const { server, close } = createRawayanaServer();
const transport = new StdioServerTransport();

const shutdown = async (): Promise<void> => {
  await close();
  await server.close();
  process.exit(0);
};

process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());

await server.connect(transport);
