import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { inflateSync } from "node:zlib";
import { applyAppIcon } from "../src/desktop/app-icon.js";

interface FakeWindow {
  setIcon(iconPath: string): void;
}

type WindowListener = (event: unknown, window: FakeWindow) => void;

const PNG_COLOR_TYPE_RGBA = 6;
const PNG_SIGNATURE_BYTES = 8;
const PNG_CHUNK_OVERHEAD_BYTES = 12;

// Every PNG row filter leaves the very first pixel unchanged.
function topLeftAlpha(png: Buffer): number | undefined {
  const data: Buffer[] = [];
  let offset = PNG_SIGNATURE_BYTES;
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    if (png.toString("ascii", offset + 4, offset + 8) === "IDAT") {
      data.push(png.subarray(offset + 8, offset + 8 + length));
    }
    offset += PNG_CHUNK_OVERHEAD_BYTES + length;
  }
  // Byte 0 is the row filter, followed by R, G, B, A.
  return inflateSync(Buffer.concat(data))[4];
}

function createFakeApp(options: { isPackaged: boolean }) {
  const dockIcons: string[] = [];
  const windowListeners: WindowListener[] = [];

  return {
    app: {
      isPackaged: options.isPackaged,
      dock: {
        setIcon(iconPath: string): void {
          dockIcons.push(path.basename(iconPath));
        },
      },
      on(_event: "browser-window-created", listener: WindowListener): void {
        windowListeners.push(listener);
      },
    },
    dockIcons,
    openWindow(): string[] {
      const icons: string[] = [];
      for (const listener of windowListeners) {
        listener({}, {
          setIcon: (iconPath) => icons.push(path.basename(iconPath)),
        });
      }
      return icons;
    },
  };
}

describe("app icon", () => {
  it("sets the Dock icon when running unpackaged on macOS", () => {
    const fake = createFakeApp({ isPackaged: false });

    applyAppIcon(fake.app, "darwin");

    assert.deepEqual(fake.dockIcons, ["icon.png"]);
  });

  it("keeps the bundle icon in the Dock when packaged", () => {
    const fake = createFakeApp({ isPackaged: true });

    applyAppIcon(fake.app, "darwin");

    assert.deepEqual(fake.dockIcons, []);
  });

  for (const platform of ["win32", "linux"] as const) {
    it(`gives every window the icon on ${platform}`, () => {
      const fake = createFakeApp({ isPackaged: false });

      applyAppIcon(fake.app, platform);

      assert.deepEqual(
        [fake.openWindow(), fake.openWindow()],
        [["icon.png"], ["icon.png"]],
      );
    });
  }

  it("ships a 1024px packaging image with a transparent margin", () => {
    const png = readFileSync(new URL("../build/icon.png", import.meta.url));

    assert.equal(png.readUInt32BE(16), 1024);
    assert.equal(png.readUInt32BE(20), 1024);
    assert.equal(png[25], PNG_COLOR_TYPE_RGBA);
    assert.equal(topLeftAlpha(png), 0);
  });
});
