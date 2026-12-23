#!/usr/bin/env node
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Request, Response } from "express";
import { ApprovalServer } from "./approval-server.js";
import { BrowserSession } from "./browser-session.js";
import { createRawayanaServer } from "./server.js";

const host = "127.0.0.1";
const port = Number(process.env.RAWAYANA_MCP_PORT ?? 3740);
const approvals = new ApprovalServer();
const browser = new BrowserSession(approvals);
const app = createMcpExpressApp({ host });

app.post("/mcp", async (request: Request, response: Response) => {
  const { server } = createRawayanaServer(browser);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(request, response, request.body);
  } catch (error) {
    if (!response.headersSent) {
      response.status(500).json({
        jsonrpc: "2.0",
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : "Internal server error",
        },
        id: null,
      });
    }
  } finally {
    response.on("close", () => {
      void transport.close();
      void server.close();
    });
  }
});

app.get("/mcp", (_request: Request, response: Response) => {
  response.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed" },
    id: null,
  });
});

app.delete("/mcp", (_request: Request, response: Response) => {
  response.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed" },
    id: null,
  });
});

const listener = app.listen(port, host, (error?: Error) => {
  if (error) throw error;
  console.log(`Rawayana Tickets MCP: http://${host}:${port}/mcp`);
});

const shutdown = async (): Promise<void> => {
  await browser.stop();
  listener.close(() => process.exit(0));
};

process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
