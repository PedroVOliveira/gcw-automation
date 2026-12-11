import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { inflateSync } from "node:zlib";
import { resolveTrayIconPath } from "../src/desktop/app-icon.js";

const PNG_SIGNATURE_BYTES = 8;
const PNG_CHUNK_OVERHEAD_BYTES = 12;
const PNG_CHUNK_TYPE_OFFSET = 4;
const PNG_CHUNK_DATA_OFFSET = 8;
// IHDR fields, counted from the start of the file.
const PNG_WIDTH_OFFSET = 16;
const PNG_HEIGHT_OFFSET = 20;
const PNG_BIT_DEPTH_OFFSET = 24;
const PNG_COLOR_TYPE_OFFSET = 25;
const PNG_BIT_DEPTH = 8;
const PNG_COLOR_TYPE_RGBA = 6;
const RGBA_CHANNELS = 4;
const BASE_SIZE = 16;

function paeth(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft;
  const distances = [left, up, upLeft].map((v) => Math.abs(estimate - v));
  const best = Math.min(...distances);
  return [left, up, upLeft][distances.indexOf(best)] ?? 0;
}

/** Decodes the 8-bit, non-interlaced RGBA PNGs the tray ships. */
function readRgba(png: Buffer) {
  assert.equal(png[PNG_BIT_DEPTH_OFFSET], PNG_BIT_DEPTH, "bit depth");
  assert.equal(png[PNG_COLOR_TYPE_OFFSET], PNG_COLOR_TYPE_RGBA, "color type");
  const width = png.readUInt32BE(PNG_WIDTH_OFFSET);
  const height = png.readUInt32BE(PNG_HEIGHT_OFFSET);
  const data: Buffer[] = [];
  let offset = PNG_SIGNATURE_BYTES;
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const dataStart = offset + PNG_CHUNK_DATA_OFFSET;
    const type = png.toString("ascii", offset + PNG_CHUNK_TYPE_OFFSET, dataStart);
    if (type === "IDAT") {
      data.push(png.subarray(dataStart, dataStart + length));
    }
    offset += PNG_CHUNK_OVERHEAD_BYTES + length;
  }
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * RGBA_CHANNELS;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x += 1) {
      const at = y * stride + x;
      const left = x >= RGBA_CHANNELS ? pixels[at - RGBA_CHANNELS]! : 0;
      const up = y > 0 ? pixels[at - stride]! : 0;
      const upLeft =
        y > 0 && x >= RGBA_CHANNELS
          ? pixels[at - stride - RGBA_CHANNELS]!
          : 0;
      const predicted = [
        0,
        left,
        up,
        Math.floor((left + up) / 2),
        paeth(left, up, upLeft),
      ][filter ?? 0]!;
      pixels[at] = (raw[y * (stride + 1) + 1 + x]! + predicted) & 0xff;
    }
  }
  return { width, height, pixels };
}

/** The distinct colors of every pixel that is not fully transparent. */
function visibleColors(pixels: Buffer): string[] {
  const colors = new Set<string>();
  for (let at = 0; at < pixels.length; at += RGBA_CHANNELS) {
    if (pixels[at + 3] !== 0) {
      colors.add(pixels.subarray(at, at + 3).toString("hex"));
    }
  }
  return [...colors];
}

function readAsset(filename: string): Buffer {
  return readFileSync(new URL(`../build/${filename}`, import.meta.url));
}

describe("tray icon", () => {
  for (const platform of ["darwin", "win32", "linux"] as const) {
    const filename = path.basename(resolveTrayIconPath(platform));
    const retina = filename.replace(".png", "@2x.png");

    it(`is a one color glyph on ${platform}`, () => {
      for (const [name, size] of [
        [filename, BASE_SIZE],
        [retina, BASE_SIZE * 2],
      ] as const) {
        const { width, height, pixels } = readRgba(readAsset(name));

        assert.deepEqual([width, height], [size, size], name);
        assert.equal(visibleColors(pixels).length, 1, name);
        assert.equal(pixels[3], 0, `${name} has no transparent background`);
      }
    });
  }

  it("is a black template image on macOS", () => {
    const filename = path.basename(resolveTrayIconPath("darwin"));

    assert.match(filename, /Template\.png$/);
    assert.deepEqual(visibleColors(readRgba(readAsset(filename)).pixels), [
      "000000",
    ]);
  });

  it("is copied next to the compiled app by the build", () => {
    const { scripts } = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { scripts: { build: string } };

    for (const platform of ["darwin", "linux"] as const) {
      const filename = path.basename(resolveTrayIconPath(platform));
      for (const name of [filename, filename.replace(".png", "@2x.png")]) {
        assert.ok(existsSync(new URL(`../build/${name}`, import.meta.url)));
        assert.ok(scripts.build.includes(`dist/desktop/${name}`), name);
      }
    }
  });
});
