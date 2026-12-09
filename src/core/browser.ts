import fs from "node:fs/promises";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { GAME_LOBBY_URL, PROJECT_PATHS, VIEWPORT } from "./constants.js";

const DEFAULT_GAME_ORIGIN = new URL(GAME_LOBBY_URL).origin;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export interface PersistentGameSession {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly close: () => Promise<void>;
  readonly isEmbedded?: boolean;
}

export type ResolvedBrowserMode =
  | { readonly mode: "cdp"; readonly cdpEndpoint: string }
  | { readonly mode: "external" };

export function resolveBrowserMode(
  env: NodeJS.ProcessEnv = process.env,
): ResolvedBrowserMode {
  const endpoint = env.GCW_CDP_ENDPOINT?.trim();
  if (endpoint) {
    return { mode: "cdp", cdpEndpoint: endpoint };
  }
  return { mode: "external" };
}

function isExternalWebPageUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    return !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function selectEmbeddedGamePage(
  pages: readonly Page[],
  gameOrigin: string = DEFAULT_GAME_ORIGIN,
): Page {
  const normalizedOrigin = gameOrigin.replace(/\/+$/, "");

  const exactMatch = pages.find((page) => {
    const url = page.url();
    return (
      url === normalizedOrigin ||
      url.startsWith(`${normalizedOrigin}/`) ||
      url.startsWith(`${normalizedOrigin}?`)
    );
  });
  if (exactMatch) {
    return exactMatch;
  }

  const fallbackMatch = pages.find((page) => isExternalWebPageUrl(page.url()));
  if (fallbackMatch) {
    return fallbackMatch;
  }

  const inspectedUrls = pages.map((page) => page.url()).join(", ") || "(nenhuma)";
  throw new Error(
    `Nenhuma WebContentsView do jogo encontrada via CDP (esperado ${normalizedOrigin}; paginas visiveis: ${inspectedUrls}).`,
  );
}

const BROWSER_CHANNELS: readonly (string | undefined)[] = [
  "chrome",
  "msedge",
  undefined,
];

async function launchWithFallbackChannel(
  userDataDir: string,
): Promise<BrowserContext> {
  const baseOptions = {
    headless: false,
    viewport: null,
    args: [`--window-size=${VIEWPORT.width},${VIEWPORT.height}`],
  };

  let lastError: unknown = null;

  for (const channel of BROWSER_CHANNELS) {
    try {
      const options = channel ? { ...baseOptions, channel } : baseOptions;
      return await chromium.launchPersistentContext(userDataDir, options);
    } catch (error: unknown) {
      lastError = error;
    }
  }

  const detail = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(
    `Nenhum navegador compativel encontrado (Chrome, Edge ou Playwright Chromium). Instale o Google Chrome ou Microsoft Edge e tente novamente. Detalhe: ${detail}`,
  );
}

export interface CdpConnector {
  readonly connectOverCDP: (endpointURL: string) => Promise<Browser>;
}

export interface ConnectEmbeddedBrowserOptions {
  readonly connector?: CdpConnector;
  readonly gameOrigin?: string;
}

export interface OpenGameBrowserSessionOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly userDataDir?: string;
  readonly connector?: CdpConnector;
  readonly gameOrigin?: string;
  readonly launchExternal?: (
    userDataDir?: string,
  ) => Promise<PersistentGameSession>;
}

const CLOSE_TIMEOUT_MS = 3_000;

async function closeWithTimeout(closeFn: () => Promise<void>): Promise<void> {
  await Promise.race([
    closeFn().catch(() => {}),
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, CLOSE_TIMEOUT_MS);
      timer.unref();
    }),
  ]);
}

export async function connectEmbeddedGameBrowser(
  cdpEndpoint: string,
  options: ConnectEmbeddedBrowserOptions = {},
): Promise<PersistentGameSession> {
  const connector = options.connector ?? chromium;
  const browser = await connector.connectOverCDP(cdpEndpoint);

  let page: Page;
  try {
    const pages = browser.contexts().flatMap((ctx) => ctx.pages());
    page = selectEmbeddedGamePage(pages, options.gameOrigin);
  } catch (error: unknown) {
    await closeWithTimeout(() => browser.close());
    throw error;
  }

  const context = page.context();

  let disconnected = false;
  const close = async (): Promise<void> => {
    if (disconnected) {
      return;
    }
    disconnected = true;
    // Only disconnect Playwright's CDP client; never close context or page so the embedded WebContentsView stays open.
    await closeWithTimeout(() => browser.close());
  };

  return { context, page, close, isEmbedded: true };
}

export async function openGameBrowserSession(
  options: OpenGameBrowserSessionOptions = {},
): Promise<PersistentGameSession> {
  const resolved = resolveBrowserMode(options.env);
  if (resolved.mode === "cdp") {
    const connectOptions: ConnectEmbeddedBrowserOptions = {
      ...(options.connector !== undefined
        ? { connector: options.connector }
        : {}),
      ...(options.gameOrigin !== undefined
        ? { gameOrigin: options.gameOrigin }
        : {}),
    };
    return connectEmbeddedGameBrowser(resolved.cdpEndpoint, connectOptions);
  }

  const launchExternal = options.launchExternal ?? launchPersistentGameBrowser;
  return launchExternal(options.userDataDir);
}

export async function launchPersistentGameBrowser(
  userDataDir: string = PROJECT_PATHS.userDataDir,
): Promise<PersistentGameSession> {
  await fs.mkdir(userDataDir, { recursive: true });

  const context = await launchWithFallbackChannel(userDataDir);

  const existingPage = context.pages()[0];
  const page = existingPage ?? (await context.newPage());

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    await closeWithTimeout(() => context.close());
  };

  return { context, page, close, isEmbedded: false };
}
