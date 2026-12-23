#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { Request, Response } from "express";
import { ApprovalServer } from "./approval-server.js";
import { BrowserSession } from "./browser-session.js";
import { createRawayanaServer } from "./server.js";

const host = "127.0.0.1";
const port = Number(process.env.RAWAYANA_MCP_PORT ?? 3740);
const approvals = new ApprovalServer();
const browser = new BrowserSession(approvals);
const app = createMcpExpressApp({ host });

type McpSession = {
  server: ReturnType<typeof createRawayanaServer>["server"];
  transport: StreamableHTTPServerTransport;
};

const sessions = new Map<string, McpSession>();

const jsonError = (response: Response, status: number, code: number, message: string): void => {
  response.status(status).json({
    jsonrpc: "2.0",
    error: { code, message },
    id: null,
  });
};

app.post("/mcp", async (request: Request, response: Response) => {
  const sessionHeader = request.headers["mcp-session-id"];
  const sessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;

  try {
    if (sessionId) {
      const session = sessions.get(sessionId);
      if (!session) {
        jsonError(response, 404, -32001, "Session not found");
        return;
      }
      await session.transport.handleRequest(request, response, request.body);
      return;
    }

    if (!isInitializeRequest(request.body)) {
      jsonError(response, 400, -32000, "Bad Request: No valid session ID provided");
      return;
    }

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (newSessionId) => {
        sessions.set(newSessionId, { server, transport });
      },
    });
    const { server } = createRawayanaServer(browser);
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
      void server.close();
    };

    await server.connect(transport);
    await transport.handleRequest(request, response, request.body);
  } catch (error) {
    if (!response.headersSent) {
      jsonError(
        response,
        500,
        -32603,
        error instanceof Error ? error.message : "Internal server error",
      );
    }
  }
});

const requireSession = async (request: Request, response: Response): Promise<void> => {
  const sessionHeader = request.headers["mcp-session-id"];
  const sessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;
  const session = sessionId ? sessions.get(sessionId) : undefined;
  if (!session) {
    jsonError(response, sessionId ? 404 : 400, -32000, "Missing or unknown session ID");
    return;
  }
  await session.transport.handleRequest(request, response);
};

app.get("/mcp", (request, response) => void requireSession(request, response));
app.delete("/mcp", (request, response) => void requireSession(request, response));

const listener = app.listen(port, host, (error?: Error) => {
  if (error) throw error;
  console.log(`Rawayana Tickets MCP: http://${host}:${port}/mcp`);
});

const shutdown = async (): Promise<void> => {
  await Promise.all([...sessions.values()].map((session) => session.transport.close()));
  await browser.stop();
  listener.close(() => process.exit(0));
};

process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
