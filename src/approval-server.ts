import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";

export type ApprovalState = "pending" | "executing" | "approved" | "rejected" | "failed";

export type Approval = {
  id: string;
  description: string;
  url: string;
  createdAt: string;
  state: ApprovalState;
  error?: string;
};

type InternalApproval = Approval & {
  execute: () => Promise<void>;
};

function htmlEscape(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#039;",
    };
    return entities[character];
  });
}

export class ApprovalServer {
  private readonly approvals = new Map<string, InternalApproval>();
  private server = createServer(this.handleRequest.bind(this));

  constructor(private readonly port = Number(process.env.RAWAYANA_APPROVAL_PORT ?? 3737)) {}

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<void> {
    if (this.server.listening) return;
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.port, "127.0.0.1", () => {
        this.server.off("error", reject);
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    if (!this.server.listening) return;
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => (error ? reject(error) : resolve()));
    });
  }

  create(description: string, url: string, execute: () => Promise<void>): Approval {
    const approval: InternalApproval = {
      id: randomUUID(),
      description,
      url,
      createdAt: new Date().toISOString(),
      state: "pending",
      execute,
    };
    this.approvals.set(approval.id, approval);
    return this.publicApproval(approval);
  }

  get(id: string): Approval | undefined {
    const approval = this.approvals.get(id);
    return approval ? this.publicApproval(approval) : undefined;
  }

  list(): Approval[] {
    return [...this.approvals.values()]
      .map((approval) => this.publicApproval(approval))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  private publicApproval(approval: InternalApproval): Approval {
    const { execute: _execute, ...result } = approval;
    return result;
  }

  private async readBody(request: IncomingMessage): Promise<URLSearchParams> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
  }

  private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method === "POST" && request.url === "/decision") {
      const body = await this.readBody(request);
      const approval = this.approvals.get(body.get("id") ?? "");
      if (!approval || approval.state !== "pending") {
        response.writeHead(409, { Location: "/" });
        response.end();
        return;
      }

      if (body.get("decision") === "reject") {
        approval.state = "rejected";
      } else {
        approval.state = "executing";
        try {
          await approval.execute();
          approval.state = "approved";
        } catch (error) {
          approval.state = "failed";
          approval.error = error instanceof Error ? error.message : String(error);
        }
      }
      response.writeHead(303, { Location: "/" });
      response.end();
      return;
    }

    if (request.method !== "GET" || request.url !== "/") {
      response.writeHead(404).end("Not found");
      return;
    }

    const pending = this.list().filter((approval) => approval.state === "pending");
    const history = this.list().filter((approval) => approval.state !== "pending").slice(0, 10);
    const cards = pending.length
      ? pending
          .map(
            (approval) => `
              <article>
                <p class="eyebrow">Confirmación requerida</p>
                <h2>${htmlEscape(approval.description)}</h2>
                <p class="url">${htmlEscape(approval.url)}</p>
                <form method="post" action="/decision">
                  <input type="hidden" name="id" value="${approval.id}">
                  <button name="decision" value="reject" class="secondary">Rechazar</button>
                  <button name="decision" value="approve">Aprobar una vez</button>
                </form>
              </article>`,
          )
          .join("")
      : `<article><h2>No hay acciones pendientes</h2><p>El agente puede seguir navegando de forma segura.</p></article>`;

    const rows = history
      .map(
        (approval) =>
          `<li><strong>${htmlEscape(approval.state)}</strong> ${htmlEscape(approval.description)}</li>`,
      )
      .join("");

    response.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
    });
    response.end(`<!doctype html>
      <html lang="es">
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <meta http-equiv="refresh" content="3">
        <title>Rawayana Tickets · Aprobaciones</title>
        <style>
          :root { color-scheme: dark; font-family: Inter, system-ui, sans-serif; background:#09110d; color:#f4f7f5; }
          body { max-width:760px; margin:0 auto; padding:48px 20px; }
          header { margin-bottom:28px; }
          h1 { font-size:clamp(2rem,7vw,4.5rem); margin:0; letter-spacing:-.06em; color:#d7ff58; }
          header p, article p { color:#aebbb4; }
          article { background:#111d17; border:1px solid #294033; border-radius:20px; padding:24px; margin:16px 0; }
          .eyebrow { color:#d7ff58; text-transform:uppercase; font-size:.75rem; letter-spacing:.14em; }
          .url { font-family:ui-monospace, monospace; overflow-wrap:anywhere; }
          form { display:flex; gap:12px; margin-top:24px; }
          button { border:0; border-radius:12px; padding:13px 18px; font-weight:700; background:#d7ff58; color:#152000; cursor:pointer; }
          button.secondary { background:#25342c; color:#f4f7f5; }
          ul { padding-left:20px; color:#aebbb4; }
        </style>
      </head>
      <body>
        <header><h1>Rawayana Tickets</h1><p>Solo tú autorizas compras y pagos.</p></header>
        <main>${cards}</main>
        ${rows ? `<section><h2>Actividad reciente</h2><ul>${rows}</ul></section>` : ""}
      </body>
      </html>`);
  }
}
