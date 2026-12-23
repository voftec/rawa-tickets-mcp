import { existsSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { chromium, type Browser, type Page } from "playwright-core";
import {
  actionRequiresApproval,
  actionRequiresHandoff,
  isSensitiveField,
  redactUrl,
  type ElementDescription,
} from "./security.js";
import type { ApprovalServer } from "./approval-server.js";

type InteractiveElement = ElementDescription & {
  ref: string;
  tag: string;
  role?: string;
  disabled: boolean;
};

type NetworkEntry = {
  at: string;
  method: string;
  status: number;
  type: string;
  url: string;
};

type QueueWatch = {
  id: string;
  page: Page;
  state: "watching" | "ready" | "failed" | "stopped";
  startedAt: string;
  initialUrl: string;
  currentUrl: string;
  message: string;
  timer?: NodeJS.Timeout;
  inFlight?: boolean;
};

type AvailabilityWatch = {
  id: string;
  page: Page;
  state: "watching" | "matched" | "reserved" | "failed" | "stopped";
  startedAt: string;
  selector: string;
  availablePattern: string;
  quantity: number;
  message: string;
  matched?: Array<Record<string, unknown>>;
  reservedAt?: string;
  expiresAt?: string;
  timer?: NodeJS.Timeout;
  inFlight?: boolean;
};

export type SeatCandidate = {
  seatId: number;
  section: string;
  sectionId?: string;
  row: string;
  number: string;
  available: boolean;
};

function seatNumber(seat: SeatCandidate): number {
  const match = seat.number.match(/\d+/);
  return match ? Number(match[0]) : Number.POSITIVE_INFINITY;
}

function validSeat(seat: SeatCandidate): boolean {
  return (
    Number.isFinite(seat.seatId) &&
    seat.row.trim().length > 0 &&
    Number.isFinite(seatNumber(seat))
  );
}

function sortedBySeatNumber(seats: SeatCandidate[]): SeatCandidate[] {
  return [...seats].sort((left, right) => {
    const numeric = seatNumber(left) - seatNumber(right);
    return numeric || left.seatId - right.seatId;
  });
}

function bestNearbyGroup(
  seats: SeatCandidate[],
  quantity: number,
  maxGap: number,
): SeatCandidate[] {
  const ordered = sortedBySeatNumber(seats);
  let best: SeatCandidate[] = [];
  let bestSpan = Number.POSITIVE_INFINITY;
  for (let start = 0; start <= ordered.length - quantity; start += 1) {
    const group = ordered.slice(start, start + quantity);
    const numbers = group.map(seatNumber);
    const gaps = numbers.slice(1).map((number, index) => number - numbers[index]);
    if (gaps.some((gap) => gap < 1 || gap > maxGap)) continue;
    const span = numbers[numbers.length - 1] - numbers[0];
    if (span < bestSpan) {
      best = group;
      bestSpan = span;
    }
  }
  return best;
}

export function chooseSeats(
  candidates: SeatCandidate[],
  quantity: number,
  contiguous: boolean,
  maxGap?: number,
): SeatCandidate[] {
  const usable = candidates.filter(validSeat);
  if (quantity < 1 || usable.length < quantity) return [];
  if (!contiguous && maxGap == null) return usable.slice(0, quantity);

  const byRow = new Map<string, SeatCandidate[]>();
  for (const candidate of usable) {
    const row = byRow.get(candidate.row) ?? [];
    row.push(candidate);
    byRow.set(candidate.row, row);
  }

  let best: SeatCandidate[] = [];
  let bestSpan = Number.POSITIVE_INFINITY;
  for (const row of byRow.values()) {
    const group = contiguous
      ? bestNearbyGroup(row, quantity, 1)
      : bestNearbyGroup(row, quantity, Math.max(1, maxGap ?? 1));
    if (group.length !== quantity) continue;
    const first = seatNumber(group[0]);
    const last = seatNumber(group[group.length - 1]);
    const span = last - first;
    if (span < bestSpan) {
      best = group;
      bestSpan = span;
    }
  }
  return best;
}

type SeatWatch = {
  id: string;
  page: Page;
  state: "watching" | "matched" | "reserved" | "failed" | "stopped";
  startedAt: string;
  section: string;
  row?: string;
  quantity: number;
  contiguous: boolean;
  maxGap?: number;
  autoSelect: boolean;
  message: string;
  matched?: SeatCandidate[];
  reservedAt?: string;
  expiresAt?: string;
  timer?: NodeJS.Timeout;
  inFlight?: boolean;
};

const DEFAULT_CDP_PORT = Number(process.env.RAWAYANA_CDP_PORT ?? 9222);
const DEFAULT_START_URL = "https://rawayana2027.ticketmundo.com.ve/";
const EVENT_DATES = [
  { date: "2027-04-02", functionNumber: 1, eventId: 3274, soldOut: false },
  { date: "2027-04-03", functionNumber: 2, soldOut: true },
  { date: "2027-04-04", functionNumber: 3, eventId: 3287, soldOut: false },
  { date: "2027-04-09", functionNumber: 4, eventId: 3291, soldOut: false },
  { date: "2027-04-10", functionNumber: 5, soldOut: true },
  { date: "2027-04-11", functionNumber: 6, soldOut: true },
] as const;

function chromeCandidates(): string[] {
  if (process.env.RAWAYANA_CHROME_PATH) return [process.env.RAWAYANA_CHROME_PATH];

  if (platform() === "win32") {
    return [
      join(process.env.PROGRAMFILES ?? "", "Google", "Chrome", "Application", "chrome.exe"),
      join(process.env["PROGRAMFILES(X86)"] ?? "", "Google", "Chrome", "Application", "chrome.exe"),
      join(process.env.LOCALAPPDATA ?? "", "Google", "Chrome", "Application", "chrome.exe"),
      join(process.env.PROGRAMFILES ?? "", "Microsoft", "Edge", "Application", "msedge.exe"),
    ];
  }
  if (platform() === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      join(homedir(), "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
    ];
  }
  return [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
  ];
}

function findChrome(): string {
  const executable = chromeCandidates().find((candidate) => candidate && existsSync(candidate));
  if (!executable) {
    throw new Error(
      "No encontré Chrome o Edge. Define RAWAYANA_CHROME_PATH con la ruta del navegador.",
    );
  }
  return executable;
}

function openExternal(url: string): void {
  if (platform() === "win32") {
    spawn("rundll32", ["url.dll,FileProtocolHandler", url], {
      detached: true,
      stdio: "ignore",
    }).unref();
    return;
  }
  const command = platform() === "darwin" ? "open" : "xdg-open";
  spawn(command, [url], { detached: true, stdio: "ignore" }).unref();
}

async function waitForCdp(port: number, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return;
    } catch {
      // Chrome is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Chrome no abrió el puerto CDP ${port} a tiempo.`);
}

export class BrowserSession {
  private browser?: Browser;
  private readonly networkEntries: NetworkEntry[] = [];
  private trackedPages = new WeakSet<Page>();
  private queueWatch?: QueueWatch;
  private availabilityWatch?: AvailabilityWatch;
  private seatWatch?: SeatWatch;

  constructor(
    private readonly approvals: ApprovalServer,
    private readonly cdpPort = DEFAULT_CDP_PORT,
  ) {}

  async start(startUrl = DEFAULT_START_URL): Promise<{
    browserUrl: string;
    approvalUrl: string;
    launched: boolean;
    status: string;
    humanRequired: boolean;
    instruction?: string;
  }> {
    await this.approvals.start();
    let launched = false;

    try {
      await waitForCdp(this.cdpPort, 750);
    } catch {
      const profile =
        process.env.RAWAYANA_CHROME_PROFILE ??
        join(homedir(), ".rawayana-tickets", "chrome-profile");
      const executable = findChrome();
      const child = spawn(
        executable,
        [
          `--remote-debugging-port=${this.cdpPort}`,
          `--user-data-dir=${profile}`,
          "--no-first-run",
          "--no-default-browser-check",
          startUrl,
        ],
        { detached: true, stdio: "ignore" },
      );
      child.unref();
      launched = true;
      await waitForCdp(this.cdpPort);
    }

    this.browser = await chromium.connectOverCDP(`http://127.0.0.1:${this.cdpPort}`);
    this.trackAllPages();

    const page = await this.activePage();
    if (!launched && page.url() === "about:blank") {
      await page.goto(startUrl, { waitUntil: "domcontentloaded" });
    }

    const context = this.browser.contexts()[0];
    const approvalPage = await context.newPage();
    await approvalPage.goto(this.approvals.url);
    await page.bringToFront();
    const bodyText = await page.locator("body").innerText().catch(() => "");
    const humanRequired = await this.hasHumanChallenge(page, bodyText);

    return {
      browserUrl: page.url(),
      approvalUrl: this.approvals.url,
      launched,
      status: humanRequired ? "human_required" : "ready",
      humanRequired,
      instruction: humanRequired
        ? "Pide al humano que complete la verificación de Cloudflare en la ventana visible de Chrome. Después ejecuta browser_snapshot para comprobar que desapareció."
        : undefined,
    };
  }

  async stop(): Promise<void> {
    if (this.queueWatch?.timer) clearInterval(this.queueWatch.timer);
    if (this.availabilityWatch?.timer) clearInterval(this.availabilityWatch.timer);
    if (this.seatWatch?.timer) clearInterval(this.seatWatch.timer);
    await this.browser?.close();
    this.browser = undefined;
    await this.approvals.stop();
  }

  async navigate(url: string): Promise<Record<string, unknown>> {
    const parsed = new URL(url);
    if (!["http:", "https:"].includes(parsed.protocol)) {
      throw new Error("Solo se permiten URLs http y https.");
    }
    const page = await this.activePage();
    await page.goto(parsed.toString(), { waitUntil: "domcontentloaded" });
    return this.pageState(page);
  }

  async snapshot(): Promise<Record<string, unknown>> {
    const page = await this.activePage();
    const elements = await page.locator(
      "a,button,input,select,textarea,[role='button'],[role='link'],[tabindex],g.sectionZoneSvg",
    ).evaluateAll((nodes) => {
      let index = 0;
      return nodes.flatMap((node) => {
        const element = node as HTMLElement;
        const style = window.getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        const visible =
          style.visibility !== "hidden" &&
          style.display !== "none" &&
          rect.width > 0 &&
          rect.height > 0;
        if (!visible) return [];

        index += 1;
        const ref = `e${index}`;
        element.dataset.rawayanaRef = ref;
        const input = element as HTMLInputElement;
        return [{
          ref,
          tag: element.tagName.toLowerCase(),
          role: element.getAttribute("role") ?? undefined,
          text: (element.innerText || element.textContent || "").trim().slice(0, 240),
          ariaLabel: element.getAttribute("aria-label") ?? undefined,
          title: element.getAttribute("title") ?? undefined,
          value: input.value?.slice(0, 120),
          name: input.name || undefined,
          id: element.id || undefined,
          autocomplete: input.autocomplete || undefined,
          type: input.type || undefined,
          disabled: Boolean(input.disabled || element.getAttribute("aria-disabled") === "true"),
        }];
      });
    });

    const bodyText = await page.locator("body").innerText().catch(() => "");
    return {
      ...(await this.pageState(page)),
      humanRequired: await this.hasHumanChallenge(page, bodyText),
      text: bodyText.slice(0, 12_000),
      elements: elements as InteractiveElement[],
    };
  }

  async click(ref: string): Promise<Record<string, unknown>> {
    const page = await this.activePage();
    const locator = page.locator(`[data-rawayana-ref="${this.validRef(ref)}"]`).first();
    if ((await locator.count()) === 0) {
      throw new Error("La referencia ya no existe. Ejecuta browser_snapshot otra vez.");
    }
    const description = await locator.evaluate((node) => {
      const element = node as HTMLInputElement;
      return {
        text: (element.innerText || element.textContent || "").trim(),
        ariaLabel: element.getAttribute("aria-label") ?? undefined,
        title: element.getAttribute("title") ?? undefined,
        value: element.value,
      };
    });

    if (actionRequiresHandoff(description)) {
      await page.bringToFront();
      return {
        status: "human_required",
        message:
          "La selección terminó. El checkout queda fuera del alcance del agente y debe continuarlo el humano.",
        url: redactUrl(page.url()),
      };
    }

    if (actionRequiresApproval(description)) {
      const label =
        description.text || description.ariaLabel || description.title || description.value || ref;
      const approval = this.approvals.create(
        `Hacer clic en “${label.slice(0, 160)}”`,
        redactUrl(page.url()),
        async () => {
          await locator.click();
        },
      );
      return {
        status: "human_approval_required",
        approval,
        approvalUrl: this.approvals.url,
      };
    }

    try {
      await locator.click({ timeout: 3_000 });
    } catch (error) {
      const tag = await locator.evaluate((node) => node.tagName.toLowerCase());
      if (tag !== "g" && tag !== "svg" && tag !== "path") throw error;
      await locator.evaluate((node) => {
        node.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true, view: window }),
        );
      });
    }
    return this.pageState(page);
  }

  async fill(ref: string, value: string): Promise<Record<string, unknown>> {
    const page = await this.activePage();
    const locator = page.locator(`[data-rawayana-ref="${this.validRef(ref)}"]`).first();
    if ((await locator.count()) === 0) {
      throw new Error("La referencia ya no existe. Ejecuta browser_snapshot otra vez.");
    }
    const description = await locator.evaluate((node) => {
      const element = node as HTMLInputElement;
      return {
        ariaLabel: element.getAttribute("aria-label") ?? undefined,
        name: element.name,
        id: element.id,
        autocomplete: element.autocomplete,
        type: element.type,
      };
    });
    if (isSensitiveField(description)) {
      return {
        status: "human_input_required",
        message: "Este campo es sensible. El humano debe escribirlo directamente en Chrome.",
        url: redactUrl(page.url()),
      };
    }
    await locator.fill(value);
    return this.pageState(page);
  }

  async select(ref: string, value: string): Promise<Record<string, unknown>> {
    const page = await this.activePage();
    const locator = page.locator(`[data-rawayana-ref="${this.validRef(ref)}"]`).first();
    if ((await locator.count()) === 0) {
      throw new Error("La referencia ya no existe. Ejecuta browser_snapshot otra vez.");
    }
    await locator.selectOption(value);
    return this.pageState(page);
  }

  async press(key: string): Promise<Record<string, unknown>> {
    const page = await this.activePage();
    await page.keyboard.press(key);
    return this.pageState(page);
  }

  async humanHandoff(reason: string): Promise<Record<string, unknown>> {
    const page = await this.activePage();
    await page.bringToFront();
    return {
      status: "human_required",
      reason,
      browserUrl: redactUrl(page.url()),
      instruction: "El humano debe completar este paso directamente en Chrome.",
    };
  }

  eventDates(): Record<string, unknown> {
    return {
      event: "Rawayana 2027 · Caracas",
      dates: EVENT_DATES,
    };
  }

  async changeEventDate(date: string): Promise<Record<string, unknown>> {
    const normalized = date.trim().toLowerCase();
    const numericDate =
      normalized.match(/2027[-/]0?4[-/]0?(\d{1,2})/)?.[1] ??
      normalized.match(/0?(\d{1,2})[-/]0?4(?:[-/]2027)?/)?.[1];
    const functionNumber = normalized.match(/(?:funci[oó]n|function)\s*(\d)/)?.[1];
    const dayFromWords = normalized.match(/\b(2|3|4|9|10|11)\b/)?.[1];
    const target = EVENT_DATES.find(
      (candidate) =>
        candidate.date.endsWith(`-${String(numericDate ?? dayFromWords).padStart(2, "0")}`) ||
        candidate.functionNumber === Number(functionNumber),
    );
    if (!target) {
      return {
        status: "invalid_date",
        message: "Usa una de las seis fechas publicadas para Rawayana 2027.",
        dates: EVENT_DATES,
      };
    }
    if (target.soldOut || !("eventId" in target)) {
      return {
        status: "sold_out",
        message: `La función ${target.functionNumber} del ${target.date} está marcada como agotada.`,
        date: target,
      };
    }

    this.stopQueueWatch();
    this.stopAvailabilityWatch();
    this.stopSeatWatch();
    const page = await this.activePage();
    await page.goto(`https://ticketsve.ticketmundo.com.ve/event/preselection/${target.eventId}`, {
      waitUntil: "domcontentloaded",
    });
    const state = await this.pageState(page);
    const bodyText = await page.locator("body").innerText().catch(() => "");
    const humanRequired = await this.hasHumanChallenge(page, bodyText);
    return {
      status: humanRequired ? "human_required" : "date_changed",
      date: target,
      ...state,
      instruction: humanRequired
        ? "El humano debe completar la verificación en esta misma ventana."
        : "Inicia queue_watch_start si la fecha abrió una cola virtual.",
    };
  }

  async startQueueWatch(intervalSeconds = 5): Promise<Record<string, unknown>> {
    const page = await this.activePage();
    if (this.queueWatch?.timer) clearInterval(this.queueWatch.timer);

    const watch: QueueWatch = {
      id: crypto.randomUUID(),
      page,
      state: "watching",
      startedAt: new Date().toISOString(),
      initialUrl: redactUrl(page.url()),
      currentUrl: redactUrl(page.url()),
      message: "Vigilando la cola virtual.",
    };
    this.queueWatch = watch;

    const inspect = async (): Promise<void> => {
      if (watch.state !== "watching" || watch.inFlight) return;
      watch.inFlight = true;
      try {
        const currentPage = watch.page;
        if (currentPage.isClosed()) throw new Error("La pestaña vigilada fue cerrada.");
        const bodyText = await currentPage.locator("body").innerText().catch(() => "");
        const title = await currentPage.title();
        watch.currentUrl = redactUrl(currentPage.url());
        const queuePattern =
          /queue|waiting room|virtual line|sala de espera|fila virtual|turno|cloudflare|just a moment|checking your browser|verifica que eres humano/i;
        const stillWaiting =
          queuePattern.test(`${currentPage.url()}\n${title}\n${bodyText.slice(0, 3_000)}`) ||
          (await this.hasHumanChallenge(currentPage, bodyText));
        if (!stillWaiting) {
          watch.state = "ready";
          watch.message = "La cola terminó y la página de compra está disponible.";
          if (watch.timer) clearInterval(watch.timer);
          await currentPage.bringToFront();
        }
      } catch (error) {
        watch.state = "failed";
        watch.message = error instanceof Error ? error.message : String(error);
        if (watch.timer) clearInterval(watch.timer);
      } finally {
        watch.inFlight = false;
      }
    };

    watch.timer = setInterval(() => void inspect(), Math.max(2, intervalSeconds) * 1_000);
    await inspect();
    return this.publicQueueWatch(watch);
  }

  queueWatchStatus(): Record<string, unknown> {
    if (!this.queueWatch) {
      return { state: "not_started", message: "La vigilancia de cola no está activa." };
    }
    return this.publicQueueWatch(this.queueWatch);
  }

  async queueSessionDiagnostics(): Promise<Record<string, unknown>> {
    if (!this.browser) {
      throw new Error("El navegador no está conectado. Ejecuta browser_start primero.");
    }
    const pages = this.browser
      .contexts()
      .flatMap((context) => context.pages())
      .filter((page) => /ticketmundo\.(?:com|com\.ve|live)/i.test(page.url()));
    const tabs = await Promise.all(
      pages.map(async (page, index) => {
        const state = await page
          .evaluate(async () => {
            const digest = async (value: string | null): Promise<string | null> => {
              if (!value) return null;
              const bytes = new TextEncoder().encode(value);
              const hash = await crypto.subtle.digest("SHA-256", bytes);
              return [...new Uint8Array(hash)]
                .slice(0, 6)
                .map((byte) => byte.toString(16).padStart(2, "0"))
                .join("");
            };
            const queueHost = sessionStorage.getItem("tm-cola-puesto");
            const presalePass = sessionStorage.getItem("tm-preventa-pase");
            return {
              queueHostPresent: Boolean(queueHost),
              queueHostFingerprint: await digest(queueHost),
              presalePassPresent: Boolean(presalePass),
              presalePassFingerprint: await digest(presalePass),
              presaleLandingPresent: Boolean(sessionStorage.getItem("tm-preventa-landing")),
              presaleContextPresent: Boolean(sessionStorage.getItem("tm-preventa-contexto")),
            };
          })
          .catch(() => ({
            queueHostPresent: false,
            queueHostFingerprint: null,
            presalePassPresent: false,
            presalePassFingerprint: null,
            presaleLandingPresent: false,
            presaleContextPresent: false,
          }));
        return {
          tab: index + 1,
          url: redactUrl(page.url()),
          ...state,
        };
      }),
    );
    const fingerprints = tabs
      .map((tab) => tab.queueHostFingerprint)
      .filter((value): value is string => Boolean(value));
    const duplicateQueueHost = new Set(fingerprints).size < fingerprints.length;
    return {
      tabs,
      duplicateQueueHost,
      interpretation: duplicateQueueHost
        ? "Dos pestañas comparten el mismo puesto de cola. Una salida o cambio de recurso puede invalidar la otra."
        : "No hay un puesto de cola duplicado entre las pestañas observadas.",
    };
  }

  stopQueueWatch(): Record<string, unknown> {
    if (!this.queueWatch) return { state: "not_started" };
    if (this.queueWatch.timer) clearInterval(this.queueWatch.timer);
    this.queueWatch.state = "stopped";
    this.queueWatch.message = "Vigilancia detenida.";
    return this.publicQueueWatch(this.queueWatch);
  }

  async inspect(selector: string): Promise<Record<string, unknown>> {
    const page = await this.activePage();
    const locator = page.locator(selector);
    const count = await locator.count();
    const elements = await locator.evaluateAll((nodes) =>
      nodes.slice(0, 100).map((node) => {
        const element = node as HTMLElement;
        const style = window.getComputedStyle(element);
        const attributes = Object.fromEntries(
          [...element.attributes]
            .filter((attribute) => !/token|secret|session/i.test(attribute.name))
            .slice(0, 30)
            .map((attribute) => [attribute.name, attribute.value.slice(0, 300)]),
        );
        return {
          tag: element.tagName.toLowerCase(),
          text: (element.innerText || element.textContent || "").trim().slice(0, 500),
          attributes,
          computed: {
            color: style.color,
            backgroundColor: style.backgroundColor,
            fill: style.fill,
            stroke: style.stroke,
            visibility: style.visibility,
            display: style.display,
          },
        };
      }),
    );
    return { selector, count, elements };
  }

  async startAvailabilityWatch(options: {
    selector: string;
    availablePattern: string;
    quantity: number;
    intervalSeconds: number;
    holdMinutes: number;
    autoSelect: boolean;
  }): Promise<Record<string, unknown>> {
    const page = await this.activePage();
    const bodyText = await page.locator("body").innerText().catch(() => "");
    if (await this.hasHumanChallenge(page, bodyText)) {
      return {
        status: "human_required",
        message:
          "Completa la verificación de Cloudflare en Chrome antes de iniciar el monitor.",
        url: redactUrl(page.url()),
      };
    }
    await page.locator(options.selector).count();
    const pattern = new RegExp(options.availablePattern, "i");
    if (this.availabilityWatch?.timer) clearInterval(this.availabilityWatch.timer);

    const watch: AvailabilityWatch = {
      id: crypto.randomUUID(),
      page,
      state: "watching",
      startedAt: new Date().toISOString(),
      selector: options.selector,
      availablePattern: options.availablePattern,
      quantity: options.quantity,
      message: "Vigilando cambios de disponibilidad.",
    };
    this.availabilityWatch = watch;

    const inspect = async (): Promise<void> => {
      if (watch.state !== "watching" || watch.inFlight) return;
      watch.inFlight = true;
      try {
        const currentPage = watch.page;
        if (currentPage.isClosed()) throw new Error("La pestaña vigilada fue cerrada.");
        const locator = currentPage.locator(options.selector);
        const candidates = await locator.evaluateAll((nodes) =>
          nodes.map((node, index) => {
            const element = node as HTMLElement;
            const input = element as HTMLInputElement;
            const style = window.getComputedStyle(element);
            return {
              index,
              text: (element.innerText || element.textContent || "").trim().slice(0, 300),
              class: element.className?.toString().slice(0, 300),
              status: element.getAttribute("data-status"),
              ariaLabel: element.getAttribute("aria-label"),
              ariaDisabled: element.getAttribute("aria-disabled"),
              disabled: Boolean(input.disabled),
              color: style.color,
              backgroundColor: style.backgroundColor,
              fill: style.fill,
              stroke: style.stroke,
              display: style.display,
              visibility: style.visibility,
            };
          }),
        );
        const matches = candidates.filter((candidate) => {
          if (
            candidate.disabled ||
            candidate.ariaDisabled === "true" ||
            candidate.display === "none" ||
            candidate.visibility === "hidden"
          ) {
            return false;
          }
          return pattern.test(JSON.stringify(candidate));
        });
        if (matches.length < options.quantity) return;

        watch.state = "matched";
        watch.matched = matches.slice(0, options.quantity);
        watch.message = `Aparecieron ${matches.length} opciones disponibles.`;
        if (watch.timer) clearInterval(watch.timer);
        await currentPage.bringToFront();

        if (options.autoSelect) {
          for (const candidate of matches.slice(0, options.quantity)) {
            await locator.nth(candidate.index).click();
          }
          const reservedAt = new Date();
          watch.state = "reserved";
          watch.reservedAt = reservedAt.toISOString();
          watch.expiresAt = new Date(
            reservedAt.getTime() + options.holdMinutes * 60_000,
          ).toISOString();
          watch.message = `Se seleccionaron ${options.quantity} ubicaciones. Completa el checkout antes del vencimiento.`;
        }
      } catch (error) {
        watch.state = "failed";
        watch.message = error instanceof Error ? error.message : String(error);
        if (watch.timer) clearInterval(watch.timer);
      } finally {
        watch.inFlight = false;
      }
    };

    watch.timer = setInterval(
      () => void inspect(),
      Math.max(1, options.intervalSeconds) * 1_000,
    );
    await inspect();
    return this.publicAvailabilityWatch(watch);
  }

  availabilityWatchStatus(): Record<string, unknown> {
    if (!this.availabilityWatch) {
      return { state: "not_started", message: "El monitor de disponibilidad no está activo." };
    }
    const result = this.publicAvailabilityWatch(this.availabilityWatch);
    if (this.availabilityWatch.expiresAt) {
      return {
        ...result,
        remainingSeconds: Math.max(
          0,
          Math.floor((Date.parse(this.availabilityWatch.expiresAt) - Date.now()) / 1_000),
        ),
      };
    }
    return result;
  }

  stopAvailabilityWatch(): Record<string, unknown> {
    if (!this.availabilityWatch) return { state: "not_started" };
    if (this.availabilityWatch.timer) clearInterval(this.availabilityWatch.timer);
    this.availabilityWatch.state = "stopped";
    this.availabilityWatch.message = "Monitor detenido.";
    return this.publicAvailabilityWatch(this.availabilityWatch);
  }

  async seatMapSearch(options: {
    section: string;
    row?: string;
    availableOnly: boolean;
    limit: number;
  }): Promise<Record<string, unknown>> {
    const page = await this.activePage();
    const frame = await this.seatMapFrame(page);
    if (!frame) {
      return {
        status: "map_not_ready",
        message: "El mapa de asientos todavía no está abierto.",
      };
    }

    const seats = await frame.evaluate(
      ({ section, row, availableOnly, limit }) => {
        const normalize = (value: unknown): string =>
          String(value ?? "")
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/[^a-zA-Z0-9]/g, "")
            .toLowerCase();
        const expectedSection = normalize(section);
        const expectedRow = row ? normalize(row) : undefined;
        const objects = (window as unknown as { obj?: Record<string, { payload?: Record<string, unknown> }> })
          .obj;
        if (!objects) return [];

        return Object.values(objects)
          .map((item) => item?.payload)
          .filter(
            (seat): seat is Record<string, unknown> =>
              seat != null && Boolean(seat.ID) && seat.Fila != null && seat.Numero != null,
          )
          .map((seat) => {
            const available =
              !seat.unavailable && !seat.isSold && !seat.isExpired && !seat.selected;
            return {
              seatId: Number(seat.ID),
              section: String(seat.Seccion ?? seat.Zona ?? ""),
              sectionId: seat.SeccionID == null ? undefined : String(seat.SeccionID),
              row: String(seat.Fila ?? ""),
              number: String(seat.Numero ?? ""),
              available,
            };
          })
          .filter(
            (seat) =>
              normalize(seat.section) === expectedSection &&
              (!expectedRow || normalize(seat.row) === expectedRow) &&
              (!availableOnly || seat.available),
          )
          .sort((left, right) =>
            left.row === right.row
              ? Number(left.number) - Number(right.number)
              : left.row.localeCompare(right.row),
          )
          .slice(0, limit);
      },
      options,
    );

    return {
      status: "ready",
      source: "ticketmundo_reservation_state",
      section: options.section,
      row: options.row,
      count: seats.length,
      seats,
    };
  }

  async startSeatWatch(options: {
    section: string;
    row?: string;
    quantity: number;
    contiguous: boolean;
    maxGap?: number;
    autoSelect: boolean;
    holdMinutes: number;
  }): Promise<Record<string, unknown>> {
    const page = await this.activePage();
    const bodyText = await page.locator("body").innerText().catch(() => "");
    if (await this.hasHumanChallenge(page, bodyText)) {
      return {
        status: "human_required",
        message: "Completa la verificación humana antes de vigilar asientos.",
        url: redactUrl(page.url()),
      };
    }
    if (this.seatWatch?.timer) clearInterval(this.seatWatch.timer);

    const watch: SeatWatch = {
      id: crypto.randomUUID(),
      page,
      state: "watching",
      startedAt: new Date().toISOString(),
      section: options.section,
      row: options.row,
      quantity: options.quantity,
      contiguous: options.contiguous,
      maxGap: options.maxGap,
      autoSelect: options.autoSelect,
      message: "Escuchando el estado de reservas del mapa.",
    };
    this.seatWatch = watch;

    const inspect = async (): Promise<void> => {
      if (watch.state !== "watching" || watch.inFlight) return;
      watch.inFlight = true;
      try {
        const currentPage = watch.page;
        if (currentPage.isClosed()) throw new Error("La pestaña vigilada fue cerrada.");
        const frame = currentPage
          .frames()
          .find((candidate) => /SimPPMap\.html/i.test(candidate.url()));
        if (!frame) {
          watch.message = "Esperando que se abra el mapa de asientos.";
          return;
        }

        const candidates = (
          await this.seatMapSearch({
            section: options.section,
            row: options.row,
            availableOnly: true,
            limit: 5_000,
          })
        ).seats as SeatCandidate[];
        const selected = chooseSeats(
          candidates,
          options.quantity,
          options.contiguous,
          options.maxGap,
        );
        if (selected.length < options.quantity) {
          watch.message = `Hay ${candidates.length} asientos que coinciden; se necesitan ${options.quantity}.`;
          return;
        }

        watch.state = "matched";
        watch.matched = selected;
        watch.message = `Encontré ${selected.length} asientos disponibles.`;
        if (watch.timer) clearInterval(watch.timer);
        await currentPage.bringToFront();

        if (options.autoSelect) {
          const result = await frame.evaluate(async (seatIds) => {
            const scope = window as unknown as {
              obj?: Record<
                string,
                {
                  payload?: Record<string, unknown> & {
                    onClick?: (item: unknown, x: number, y: number) => void;
                  };
                }
              >;
            };
            if (!scope.obj) {
              return { selected: [], missing: seatIds, reverted: [] as number[] };
            }
            const selected: number[] = [];
            const missing: number[] = [];
            for (const seatId of seatIds) {
              const item = scope.obj[String(seatId)];
              if (
                !item?.payload ||
                item.payload.unavailable ||
                item.payload.isSold ||
                item.payload.isExpired ||
                item.payload.selected
              ) {
                missing.push(seatId);
                continue;
              }
              item.payload.onClick?.(item, 0, 0);
              selected.push(seatId);
            }
            await new Promise((resolve) => setTimeout(resolve, 900));
            const reverted = selected.filter((seatId) => {
              const payload = scope.obj?.[String(seatId)]?.payload;
              return !payload?.selected || Boolean(payload.unavailable || payload.isSold);
            });
            return { selected, missing, reverted };
          }, selected.map((seat) => seat.seatId));

          if (result.selected.length !== options.quantity || result.reverted.length > 0) {
            watch.state = "failed";
            watch.message =
              result.reverted.length > 0
                ? "El servidor revirtió una o más reservas; no las confirmó como seleccionadas."
                : `Solo se pudieron seleccionar ${result.selected.length} de ${options.quantity} asientos.`;
            return;
          }
          const reservedAt = new Date();
          watch.state = "reserved";
          watch.reservedAt = reservedAt.toISOString();
          watch.expiresAt = new Date(
            reservedAt.getTime() + options.holdMinutes * 60_000,
          ).toISOString();
          watch.message = `Se seleccionaron ${options.quantity} asientos. El checkout queda en manos del humano.`;
        }
      } catch (error) {
        watch.state = "failed";
        watch.message = error instanceof Error ? error.message : String(error);
        if (watch.timer) clearInterval(watch.timer);
      } finally {
        watch.inFlight = false;
      }
    };

    watch.timer = setInterval(() => void inspect(), 250);
    await inspect();
    return this.publicSeatWatch(watch);
  }

  seatWatchStatus(): Record<string, unknown> {
    if (!this.seatWatch) {
      return { state: "not_started", message: "El monitor de asientos no está activo." };
    }
    const result = this.publicSeatWatch(this.seatWatch);
    if (!this.seatWatch.expiresAt) return result;
    return {
      ...result,
      remainingSeconds: Math.max(
        0,
        Math.floor((Date.parse(this.seatWatch.expiresAt) - Date.now()) / 1_000),
      ),
    };
  }

  stopSeatWatch(): Record<string, unknown> {
    if (!this.seatWatch) return { state: "not_started" };
    if (this.seatWatch.timer) clearInterval(this.seatWatch.timer);
    this.seatWatch.state = "stopped";
    this.seatWatch.message = "Monitor de asientos detenido.";
    return this.publicSeatWatch(this.seatWatch);
  }

  openApprovalDashboard(): Record<string, unknown> {
    openExternal(this.approvals.url);
    return { status: "opened", approvalUrl: this.approvals.url };
  }

  approvalStatus(id: string): Record<string, unknown> {
    const approval = this.approvals.get(id);
    if (!approval) throw new Error("No existe esa solicitud de aprobación.");
    return { approval };
  }

  networkLog(filter?: string, limit = 50): NetworkEntry[] {
    const expression = filter ? new RegExp(filter, "i") : undefined;
    return this.networkEntries
      .filter((entry) => !expression || expression.test(entry.url))
      .slice(-Math.min(Math.max(limit, 1), 200));
  }

  private async seatMapFrame(page: Page, timeoutMs = 4_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const frame = page.frames().find((candidate) => /SimPPMap\.html/i.test(candidate.url()));
      if (frame) return frame;
      await page.waitForTimeout(150);
    }
    return undefined;
  }

  private async activePage(): Promise<Page> {
    if (!this.browser) {
      throw new Error("El navegador no está conectado. Ejecuta browser_start primero.");
    }
    this.trackAllPages();
    const pages = this.browser.contexts().flatMap((context) => context.pages());
    const candidates = pages.filter((page) => !page.url().startsWith(this.approvals.url));
    const page = candidates.at(-1) ?? pages.at(-1);
    if (!page) throw new Error("Chrome no tiene ninguna pestaña abierta.");
    return page;
  }

  private trackAllPages(): void {
    if (!this.browser) return;
    for (const context of this.browser.contexts()) {
      context.on("page", (page) => this.trackPage(page));
      for (const page of context.pages()) this.trackPage(page);
    }
  }

  private trackPage(page: Page): void {
    if (this.trackedPages.has(page)) return;
    this.trackedPages.add(page);
    page.on("response", (response) => {
      const request = response.request();
      this.networkEntries.push({
        at: new Date().toISOString(),
        method: request.method(),
        status: response.status(),
        type: request.resourceType(),
        url: redactUrl(response.url()),
      });
      if (this.networkEntries.length > 2_000) this.networkEntries.splice(0, 500);
    });
  }

  private validRef(ref: string): string {
    if (!/^e\d+$/.test(ref)) throw new Error("Referencia inválida.");
    return ref;
  }

  private async pageState(page: Page): Promise<Record<string, unknown>> {
    return {
      title: await page.title(),
      url: redactUrl(page.url()),
    };
  }

  private async hasHumanChallenge(page: Page, bodyText: string): Promise<boolean> {
    const title = await page.title();
    const challengeText =
      /verify you are human|checking your browser|just a moment|verifica que eres humano|comprobando tu navegador|cloudflare/i;
    const challengeSelector = await page
      .locator("iframe[src*='challenges.cloudflare.com'], #challenge-running, .cf-challenge")
      .count();
    return challengeSelector > 0 || challengeText.test(`${title}\n${bodyText.slice(0, 2_000)}`);
  }

  private publicQueueWatch(watch: QueueWatch): Record<string, unknown> {
    const { timer: _timer, page: _page, inFlight: _inFlight, ...result } = watch;
    return result;
  }

  private publicAvailabilityWatch(watch: AvailabilityWatch): Record<string, unknown> {
    const { timer: _timer, page: _page, inFlight: _inFlight, ...result } = watch;
    return result;
  }

  private publicSeatWatch(watch: SeatWatch): Record<string, unknown> {
    const { timer: _timer, page: _page, inFlight: _inFlight, ...result } = watch;
    return result;
  }
}
