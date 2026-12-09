import fs from "node:fs/promises";
import path from "node:path";

const DEVTOOLS_ACTIVE_PORT_FILE = "DevToolsActivePort";
const DEFAULT_CDP_HOST = "127.0.0.1";
const DEFAULT_RESOLVE_TIMEOUT_MS = 5_000;
const DEFAULT_POLL_INTERVAL_MS = 50;

function parseValidTcpPort(raw: string | undefined): number | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    return null;
  }
  return parsed;
}

export function resolveCdpPortSwitch(rawPort: string | undefined): number {
  return parseValidTcpPort(rawPort) ?? 0;
}

export function parseDevToolsActivePort(contents: string): number | null {
  const firstLine = contents.split(/\r?\n/, 1)[0];
  return parseValidTcpPort(firstLine);
}

export interface ResolveCdpEndpointOptions {
  readonly explicitPort: number;
  readonly userDataDir: string;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function resolveCdpEndpoint(
  options: ResolveCdpEndpointOptions,
): Promise<string> {
  if (
    Number.isInteger(options.explicitPort) &&
    options.explicitPort >= 1 &&
    options.explicitPort <= 65535
  ) {
    return `http://${DEFAULT_CDP_HOST}:${options.explicitPort}`;
  }

  const activePortPath = path.join(
    options.userDataDir,
    DEVTOOLS_ACTIVE_PORT_FILE,
  );
  const timeoutMs = options.timeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() <= deadline) {
    try {
      const contents = await fs.readFile(activePortPath, "utf-8");
      const port = parseDevToolsActivePort(contents);
      if (port !== null) {
        return `http://${DEFAULT_CDP_HOST}:${port}`;
      }
    } catch {
      // File may not exist yet while Chromium finishes binding the ephemeral port.
    }
    if (Date.now() >= deadline) {
      break;
    }
    await delay(pollIntervalMs);
  }

  throw new Error(
    `Nao foi possivel resolver a porta CDP em ${activePortPath} dentro de ${timeoutMs}ms.`,
  );
}
