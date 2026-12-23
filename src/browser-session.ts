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
  state: "watching" | "ready" | "failed" | "stopped";
  startedAt: string;
  initialUrl: string;
  currentUrl: string;
  message: string;
  timer?: NodeJS.Timeout;
};

type AvailabilityWatch = {
  id: string;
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
};

const DEFAULT_CDP_PORT = Number(process.env.RAWAYANA_CDP_PORT ?? 9222);
const DEFAULT_START_URL = "https://rawayana2027.ticketmundo.com.ve/";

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
      "a,button,input,select,textarea,[role='button'],[role='link'],[tabindex]",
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

    await locator.click();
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

  async startQueueWatch(intervalSeconds = 5): Promise<Record<string, unknown>> {
    const page = await this.activePage();
    if (this.queueWatch?.timer) clearInterval(this.queueWatch.timer);

    const watch: QueueWatch = {
      id: crypto.randomUUID(),
      state: "watching",
      startedAt: new Date().toISOString(),
      initialUrl: redactUrl(page.url()),
      currentUrl: redactUrl(page.url()),
      message: "Vigilando la cola virtual.",
    };
    this.queueWatch = watch;

    const inspect = async (): Promise<void> => {
      if (watch.state !== "watching") return;
      try {
        const currentPage = await this.activePage();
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
      state: "watching",
      startedAt: new Date().toISOString(),
      selector: options.selector,
      availablePattern: options.availablePattern,
      quantity: options.quantity,
      message: "Vigilando cambios de disponibilidad.",
    };
    this.availabilityWatch = watch;

    const inspect = async (): Promise<void> => {
      if (watch.state !== "watching") return;
      try {
        const currentPage = await this.activePage();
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
    const { timer: _timer, ...result } = watch;
    return result;
  }

  private publicAvailabilityWatch(watch: AvailabilityWatch): Record<string, unknown> {
    const { timer: _timer, ...result } = watch;
    return result;
  }
}
