import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hasTrayHost } from "../src/desktop/tray-support.js";

describe("tray support", () => {
  for (const platform of ["darwin", "win32"] as const) {
    it(`is taken for granted on ${platform}`, () => {
      assert.equal(
        hasTrayHost(platform, () => assert.fail("D-Bus must not be asked")),
        true,
      );
    });
  }

  it("follows what the desktop reports on Linux", () => {
    const reply = (registered: boolean) => () =>
      `method return time=1.0\n   variant       boolean ${registered}\n`;

    assert.equal(hasTrayHost("linux", reply(true)), true);
    assert.equal(hasTrayHost("linux", reply(false)), false);
  });

  it("is absent on Linux when nobody answers", () => {
    const query = (): string => {
      throw new Error("org.freedesktop.DBus.Error.ServiceUnknown");
    };

    assert.equal(hasTrayHost("linux", query), false);
  });
});
