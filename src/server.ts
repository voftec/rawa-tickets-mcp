import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ApprovalServer } from "./approval-server.js";
import { BrowserSession } from "./browser-session.js";

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
};

function result(value: unknown): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
  };
}

function failure(error: unknown): ToolResult {
  return {
    content: [
      {
        type: "text",
        text: error instanceof Error ? error.message : String(error),
      },
    ],
    isError: true,
  };
}

function tool<T>(operation: () => Promise<T> | T): Promise<ToolResult> {
  return Promise.resolve()
    .then(operation)
    .then(result)
    .catch(failure);
}

export function createRawayanaServer(browserSession?: BrowserSession): {
  server: McpServer;
  close: () => Promise<void>;
} {
  const ownsBrowser = !browserSession;
  const approvals = browserSession ? undefined : new ApprovalServer();
  const browser = browserSession ?? new BrowserSession(approvals!);
  const server = new McpServer({
    name: "Rawayana Tickets",
    version: "0.1.0",
  });

  server.registerTool(
    "browser_start",
    {
      title: "Abrir navegador humano",
      description:
        "Abre Chrome visible y conecta la sesión al MCP. El humano puede resolver Cloudflare en esa misma ventana.",
      inputSchema: {
        url: z.string().url().optional().describe("Página inicial del vendedor de entradas."),
      },
    },
    ({ url }) => tool(() => browser.start(url)),
  );

  server.registerTool(
    "browser_snapshot",
    {
      title: "Leer página",
      description:
        "Devuelve texto y controles visibles con referencias e1, e2, etc. Llama esto antes de hacer clic o llenar campos.",
      inputSchema: {},
    },
    () => tool(() => browser.snapshot()),
  );

  server.registerTool(
    "browser_navigate",
    {
      title: "Navegar",
      description: "Abre una URL http o https en la pestaña controlada.",
      inputSchema: { url: z.string().url() },
    },
    ({ url }) => tool(() => browser.navigate(url)),
  );

  server.registerTool(
    "browser_click",
    {
      title: "Hacer clic",
      description:
        "Hace clic en una referencia del último snapshot. Las acciones de pago final quedan pendientes de aprobación humana.",
      inputSchema: { ref: z.string().regex(/^e\d+$/) },
    },
    ({ ref }) => tool(() => browser.click(ref)),
  );

  server.registerTool(
    "browser_fill",
    {
      title: "Llenar campo",
      description:
        "Llena un campo normal. Nunca escribe tarjetas, contraseñas, códigos de verificación ni OTP.",
      inputSchema: {
        ref: z.string().regex(/^e\d+$/),
        value: z.string(),
      },
    },
    ({ ref, value }) => tool(() => browser.fill(ref, value)),
  );

  server.registerTool(
    "browser_select",
    {
      title: "Elegir opción",
      description: "Selecciona una opción de un desplegable del último snapshot.",
      inputSchema: {
        ref: z.string().regex(/^e\d+$/),
        value: z.string(),
      },
    },
    ({ ref, value }) => tool(() => browser.select(ref, value)),
  );

  server.registerTool(
    "browser_press",
    {
      title: "Pulsar tecla",
      description: "Pulsa una tecla de Playwright, por ejemplo Enter, Tab o Escape.",
      inputSchema: { key: z.string().min(1).max(40) },
    },
    ({ key }) => tool(() => browser.press(key)),
  );

  server.registerTool(
    "human_handoff",
    {
      title: "Pedir intervención humana",
      description:
        "Trae Chrome al frente para que el humano resuelva Cloudflare, escriba datos sensibles o revise la selección.",
      inputSchema: { reason: z.string().min(1).max(500) },
    },
    ({ reason }) => tool(() => browser.humanHandoff(reason)),
  );

  server.registerTool(
    "queue_watch_start",
    {
      title: "Vigilar cola virtual",
      description:
        "Inicia vigilancia en segundo plano. El humano no tiene que esperar mirando la cola.",
      inputSchema: {
        intervalSeconds: z.number().int().min(2).max(60).default(5),
      },
    },
    ({ intervalSeconds }) => tool(() => browser.startQueueWatch(intervalSeconds)),
  );

  server.registerTool(
    "event_dates",
    {
      title: "Ver fechas",
      description: "Lista las seis funciones publicadas y cuáles están agotadas.",
      inputSchema: {},
    },
    () => tool(() => browser.eventDates()),
  );

  server.registerTool(
    "event_date_change",
    {
      title: "Cambiar fecha",
      description:
        "Cambia a otra función conservando la sesión humana y detiene los monitores de la fecha anterior.",
      inputSchema: {
        date: z
          .string()
          .min(1)
          .max(50)
          .describe("Fecha 2027-04-02, 02/04 o número de función."),
      },
    },
    ({ date }) => tool(() => browser.changeEventDate(date)),
  );

  server.registerTool(
    "queue_watch_status",
    {
      title: "Estado de cola virtual",
      description: "Indica si la cola sigue activa o si ya abrió la página de compra.",
      inputSchema: {},
    },
    () => tool(() => browser.queueWatchStatus()),
  );

  server.registerTool(
    "queue_session_diagnostics",
    {
      title: "Diagnosticar sesión de cola",
      description:
        "Comprueba si varias pestañas comparten el mismo puesto o pase de cola. Devuelve huellas irreversibles, nunca los tokens.",
      inputSchema: {},
    },
    () => tool(() => browser.queueSessionDiagnostics()),
  );

  server.registerTool(
    "queue_watch_stop",
    {
      title: "Detener vigilancia",
      description: "Detiene la vigilancia de la cola virtual.",
      inputSchema: {},
    },
    () => tool(() => browser.stopQueueWatch()),
  );

  server.registerTool(
    "network_log",
    {
      title: "Ver solicitudes de red",
      description:
        "Muestra método, estado, tipo y URL de solicitudes observadas. No expone cuerpos, cookies ni cabeceras sensibles.",
      inputSchema: {
        filter: z.string().max(200).optional(),
        limit: z.number().int().min(1).max(200).default(50),
      },
    },
    ({ filter, limit }) => tool(() => browser.networkLog(filter, limit)),
  );

  server.registerTool(
    "browser_inspect",
    {
      title: "Inspeccionar disponibilidad",
      description:
        "Inspecciona texto, atributos y colores calculados de elementos DOM o SVG para identificar cómo la página marca ubicaciones disponibles.",
      inputSchema: {
        selector: z.string().min(1).max(500),
      },
    },
    ({ selector }) => tool(() => browser.inspect(selector)),
  );

  server.registerTool(
    "availability_watch_start",
    {
      title: "Vigilar ubicaciones",
      description:
        "Vigila cambios de texto, clase, estado o color y puede seleccionar de inmediato la cantidad solicitada. Úsalo solo después de confirmar zona y cantidad con el humano.",
      inputSchema: {
        selector: z.string().min(1).max(500),
        availablePattern: z
          .string()
          .min(1)
          .max(200)
          .describe("Expresión que coincide con el color, clase, texto o estado disponible."),
        quantity: z.number().int().min(1).max(10),
        intervalSeconds: z.number().int().min(1).max(60).default(2),
        holdMinutes: z.number().int().min(1).max(60).default(10),
        autoSelect: z
          .boolean()
          .default(false)
          .describe("Selecciona las ubicaciones al aparecer; false solo avisa."),
      },
    },
    (options) => tool(() => browser.startAvailabilityWatch(options)),
  );

  server.registerTool(
    "availability_watch_status",
    {
      title: "Estado de ubicaciones",
      description:
        "Indica si aparecieron ubicaciones, cuáles fueron seleccionadas y cuánto queda de la reserva.",
      inputSchema: {},
    },
    () => tool(() => browser.availabilityWatchStatus()),
  );

  server.registerTool(
    "availability_watch_stop",
    {
      title: "Detener monitor de ubicaciones",
      description: "Detiene el monitor de disponibilidad.",
      inputSchema: {},
    },
    () => tool(() => browser.stopAvailabilityWatch()),
  );

  server.registerTool(
    "seat_map_search",
    {
      title: "Buscar asientos del mapa",
      description:
        "Busca asientos por sección y fila usando los IDs y el estado de reservas que alimentan el mapa, sin interpretar colores.",
      inputSchema: {
        section: z.string().min(1).max(100).describe("Zona o sección, por ejemplo Z-123."),
        row: z.string().min(1).max(30).optional().describe("Fila, por ejemplo C."),
        availableOnly: z.boolean().default(true),
        limit: z.number().int().min(1).max(5_000).default(100),
      },
    },
    (options) => tool(() => browser.seatMapSearch(options)),
  );

  server.registerTool(
    "seat_availability_start",
    {
      title: "Esperar disponibilidad de asientos",
      description:
        "Escucha el estado que el servidor de reservas entrega al mapa y selecciona por ID cuando aparecen suficientes asientos. El humano debe confirmar sección, fila y cantidad antes de activar autoSelect.",
      inputSchema: {
        section: z.string().min(1).max(100).describe("Zona o sección, por ejemplo Z-123."),
        row: z.string().min(1).max(30).optional().describe("Fila exacta, por ejemplo C."),
        quantity: z.number().int().min(1).max(10),
        contiguous: z
          .boolean()
          .default(false)
          .describe("Exige números consecutivos en la misma fila."),
        maxGap: z
          .number()
          .int()
          .min(1)
          .max(10)
          .optional()
          .describe("Si no son contiguos, separación máxima permitida entre asientos vecinos."),
        autoSelect: z
          .boolean()
          .default(false)
          .describe("Selecciona inmediatamente al coincidir; false solo avisa."),
        holdMinutes: z.number().int().min(1).max(30).default(10),
      },
    },
    (options) => tool(() => browser.startSeatWatch(options)),
  );

  server.registerTool(
    "seat_availability_status",
    {
      title: "Estado de disponibilidad de asientos",
      description:
        "Indica cuántos asientos coinciden, cuáles se seleccionaron y cuánto queda de la reserva.",
      inputSchema: {},
    },
    () => tool(() => browser.seatWatchStatus()),
  );

  server.registerTool(
    "seat_availability_stop",
    {
      title: "Detener espera de asientos",
      description: "Detiene el monitor programático de asientos.",
      inputSchema: {},
    },
    () => tool(() => browser.stopSeatWatch()),
  );

  server.registerTool(
    "approval_open",
    {
      title: "Abrir aprobaciones",
      description: "Abre el panel local donde el humano autoriza o rechaza el pago final.",
      inputSchema: {},
    },
    () => tool(() => browser.openApprovalDashboard()),
  );

  server.registerTool(
    "approval_status",
    {
      title: "Estado de aprobación",
      description: "Consulta si el humano aprobó o rechazó una acción protegida.",
      inputSchema: { id: z.string().uuid() },
    },
    ({ id }) => tool(() => browser.approvalStatus(id)),
  );

  return {
    server,
    close: () => (ownsBrowser ? browser.stop() : Promise.resolve()),
  };
}
