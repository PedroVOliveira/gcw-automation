import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { listRegisteredCharacters } from "../src/characters/registry.js";
import { createUiApp, type UiApp } from "../src/ui/server.js";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EXPECTED_CHARACTER_IDS = [
  "elesis",
  "lire",
  "arme",
  "lass",
  "ryan",
  "ronan",
] as const;

interface CapturedResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Buffer;
}

async function dispatchRequest(
  app: UiApp,
  method: string,
  urlPath: string,
): Promise<CapturedResponse> {
  const req = Readable.from([]) as unknown as IncomingMessage;
  req.method = method;
  req.url = urlPath;

  let status = 200;
  const headers: Record<string, string> = {};
  const chunks: Buffer[] = [];

  const res = {
    writeHead(code: number, hdrs?: Record<string, string>) {
      status = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          headers[k.toLowerCase()] = v;
        }
      }
      return this;
    },
    write(chunk: string | Buffer) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return true;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return this;
    },
  } as unknown as ServerResponse;

  await app.handleRequest(req, res);
  return { status, headers, body: Buffer.concat(chunks) };
}

describe("Character portrait assets (Visual Ticket 01)", () => {
  it("serves valid PNG portraits with cache headers for all 6 registered Characters", async () => {
    const registered = listRegisteredCharacters();
    assert.deepEqual([...registered].sort(), [...EXPECTED_CHARACTER_IDS].sort());

    const app = createUiApp();
    try {
      for (const id of registered) {
        const res = await dispatchRequest(
          app,
          "GET",
          `/assets/characters/${id}.png`,
        );
        assert.equal(res.status, 200, `expected 200 for ${id}`);
        assert.equal(res.headers["content-type"], "image/png");
        assert.equal(res.headers["cache-control"], "public, max-age=86400");
        assert.ok(
          res.body.length > PNG_MAGIC.length,
          `expected non-empty PNG body for ${id}`,
        );
        assert.deepEqual(
          res.body.subarray(0, PNG_MAGIC.length),
          PNG_MAGIC,
          `expected PNG magic bytes for ${id}`,
        );
      }
    } finally {
      await app.close();
    }
  });

  it("rejects unknown IDs, invalid extensions, nested paths, and path traversal with 404", async () => {
    const app = createUiApp();
    const invalidPaths = [
      "/assets/characters/unknown.png",
      "/assets/characters/elesis.jpg",
      "/assets/characters/elesis.svg",
      "/assets/characters/elesis",
      "/assets/characters/Elesis.png",
      "/assets/characters/nested/elesis.png",
      "/assets/characters/../dashboard.html",
      "/assets/characters/../../package.json",
      "/assets/characters/%2e%2e/dashboard.html",
      "/assets/characters/%2e%2e%2fdashboard.html",
      "/assets/characters/..%2fdashboard.html",
      "/assets/characters/%2e%2e%2fcharacters%2felesis.png",
      "/assets/characters/",
    ];

    try {
      for (const reqPath of invalidPaths) {
        const res = await dispatchRequest(app, "GET", reqPath);
        assert.equal(res.status, 404, `expected 404 for ${reqPath}`);
      }
    } finally {
      await app.close();
    }
  });

  it("copies all 6 Character portraits to dist/ui/assets/characters/ during pnpm build", async () => {
    const pnpmBin = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
    await execFileAsync(pnpmBin, ["build"], { cwd: REPO_ROOT });

    const distCharactersDir = path.join(
      REPO_ROOT,
      "dist",
      "ui",
      "assets",
      "characters",
    );
    for (const id of listRegisteredCharacters()) {
      const portraitPath = path.join(distCharactersDir, `${id}.png`);
      const bytes = await fs.readFile(portraitPath);
      assert.ok(
        bytes.length > PNG_MAGIC.length,
        `expected non-empty built PNG for ${id}`,
      );
      assert.deepEqual(
        bytes.subarray(0, PNG_MAGIC.length),
        PNG_MAGIC,
        `expected PNG magic bytes in built asset for ${id}`,
      );
    }
  });
});
