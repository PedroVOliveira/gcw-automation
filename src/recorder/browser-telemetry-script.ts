export const TELEMETRY_BINDING_NAME = "__gcwRecordEvent";

export function buildBrowserTelemetryScript(bindingName: string): string {
  return `
(() => {
  window.__gcwActiveRecordBinding = ${JSON.stringify(bindingName)};
  if (window.__gcwTelemetryInstalled) {
    return;
  }
  window.__gcwTelemetryInstalled = true;

  const emit = (type, payload) => {
    const activeName = window.__gcwActiveRecordBinding;
    const fn = typeof activeName === "string" ? window[activeName] : undefined;
    if (typeof fn === "function") {
      fn({ type, payload, clientTimestamp: Date.now() }).catch(() => {});
    }
  };

  const describeElement = (el) => {
    if (!(el instanceof Element)) {
      return null;
    }
    const text = (el.textContent || "").trim().slice(0, 80);
    return {
      tag: el.tagName.toLowerCase(),
      id: el.id || undefined,
      className: typeof el.className === "string" ? el.className.slice(0, 120) : undefined,
      text: text || undefined,
    };
  };

  window.addEventListener("keydown", (event) => {
    if (event.repeat) {
      return;
    }
    emit("keydown", {
      key: event.key,
      code: event.code,
      target: describeElement(event.target),
    });
  }, true);

  window.addEventListener("keyup", (event) => {
    emit("keyup", {
      key: event.key,
      code: event.code,
      target: describeElement(event.target),
    });
  }, true);

  window.addEventListener("pointerdown", (event) => {
    emit("pointerdown", {
      x: Math.round(event.clientX),
      y: Math.round(event.clientY),
      button: event.button,
      target: describeElement(event.target),
    });
  }, true);

  window.addEventListener("pointerup", (event) => {
    emit("pointerup", {
      x: Math.round(event.clientX),
      y: Math.round(event.clientY),
      button: event.button,
      target: describeElement(event.target),
    });
  }, true);
})();
`;
}
