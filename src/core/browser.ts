import fs from "node:fs/promises";
import { chromium, type BrowserContext, type Page } from "playwright";
import { PROJECT_PATHS, VIEWPORT } from "./constants.js";

export interface PersistentGameSession {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly close: () => Promise<void>;
}

export async function launchPersistentGameBrowser(
  userDataDir: string = PROJECT_PATHS.userDataDir,
): Promise<PersistentGameSession> {
  await fs.mkdir(userDataDir, { recursive: true });

  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    viewport: null,
    args: [`--window-size=${VIEWPORT.width},${VIEWPORT.height}`],
  });

  const existingPage = context.pages()[0];
  const page = existingPage ?? (await context.newPage());

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    await context.close();
  };

  return { context, page, close };
}
