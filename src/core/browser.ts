import fs from "node:fs/promises";
import { chromium, type BrowserContext, type Page } from "playwright";
import { PROJECT_PATHS, VIEWPORT } from "./constants.js";

export interface PersistentGameSession {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly close: () => Promise<void>;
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
    const CLOSE_TIMEOUT_MS = 3_000;
    await Promise.race([
      context.close().catch(() => {}),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, CLOSE_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
  };

  return { context, page, close };
}
