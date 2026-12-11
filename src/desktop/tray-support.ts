import { execFileSync } from "node:child_process";

const BUS_QUERY_TIMEOUT_MS = 1_000;
const STATUS_NOTIFIER_NAME = "org.kde.StatusNotifierWatcher";
const STATUS_NOTIFIER_HOST_ARGS = [
  "--session",
  "--print-reply",
  `--dest=${STATUS_NOTIFIER_NAME}`,
  "/StatusNotifierWatcher",
  "org.freedesktop.DBus.Properties.Get",
  `string:${STATUS_NOTIFIER_NAME}`,
  "string:IsStatusNotifierHostRegistered",
];

function queryStatusNotifierHost(): string {
  return execFileSync("dbus-send", STATUS_NOTIFIER_HOST_ARGS, {
    encoding: "utf8",
    timeout: BUS_QUERY_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

/**
 * Electron creates a Tray on Linux even when nothing draws it (stock GNOME),
 * so the desktop is asked whether someone hosts status icons.
 */
export function hasTrayHost(
  platform: NodeJS.Platform,
  queryHost: () => string = queryStatusNotifierHost,
): boolean {
  if (platform !== "linux") {
    return true;
  }
  try {
    return /boolean true\b/.test(queryHost());
  } catch {
    return false;
  }
}
