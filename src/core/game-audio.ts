export interface GameAudioState {
  readonly volume: number;
  readonly muted: boolean;
}

export function normalizeAudioVolume(volume: number): number {
  if (typeof volume !== "number" || !Number.isFinite(volume)) {
    return 100;
  }
  return Math.min(100, Math.max(0, Math.round(volume)));
}

function buildAudioHookScript(volume: number, muted: boolean): string {
  const safeVolume = normalizeAudioVolume(volume);
  const safeMuted = Boolean(muted);

  return `(() => {
    const CONTROLLER_KEY = "__gcwAudioController";
    const g = globalThis;
    const nextVolume = ${safeVolume};
    const nextMuted = ${safeMuted ? "true" : "false"};

    const existing = g[CONTROLLER_KEY];
    if (existing && typeof existing.setAudio === "function") {
      existing.setAudio(nextVolume, nextMuted);
      return;
    }

    const state = {
      volume: nextVolume,
      muted: nextMuted,
    };

    const masterGains = new Set();
    const masterGainSet = new WeakSet();
    const ctxMasterGains = new WeakMap();

    const logicalVolumes = new WeakMap();
    const logicalMuted = new WeakMap();
    const trackedMediaSet = new WeakSet();
    const mediaRefs = [];

    const origConnect =
      typeof AudioNode !== "undefined" && AudioNode.prototype
        ? AudioNode.prototype.connect
        : null;
    const origDisconnect =
      typeof AudioNode !== "undefined" && AudioNode.prototype
        ? AudioNode.prototype.disconnect
        : null;

    function getEffectiveGain() {
      return state.muted ? 0 : Math.min(1, Math.max(0, state.volume / 100));
    }

    function applyGainToNode(gainNode) {
      try {
        const gain = getEffectiveGain();
        if (gainNode && gainNode.gain) {
          gainNode.gain.value = gain;
          if (typeof gainNode.gain.setValueAtTime === "function" && gainNode.context) {
            try {
              gainNode.gain.setValueAtTime(gain, gainNode.context.currentTime);
            } catch {}
          }
        }
      } catch {}
    }

    function ensureMasterGain(ctx) {
      if (!ctx || typeof ctx.createGain !== "function" || !ctx.destination) {
        return null;
      }
      const cached = ctxMasterGains.get(ctx);
      if (cached) {
        return cached;
      }
      const gainNode = ctx.createGain();
      masterGainSet.add(gainNode);
      ctxMasterGains.set(ctx, gainNode);
      masterGains.add(gainNode);
      applyGainToNode(gainNode);
      if (origConnect) {
        origConnect.call(gainNode, ctx.destination);
      }
      return gainNode;
    }

    function wrapAudioContextCtor(name) {
      const Original = g[name];
      if (typeof Original !== "function") {
        return;
      }
      try {
        g[name] = new Proxy(Original, {
          construct(target, args, newTarget) {
            const ctx = Reflect.construct(target, args, newTarget);
            try {
              ensureMasterGain(ctx);
            } catch {}
            return ctx;
          },
        });
      } catch {}
    }

    wrapAudioContextCtor("AudioContext");
    wrapAudioContextCtor("webkitAudioContext");

    if (origConnect && typeof AudioNode !== "undefined" && AudioNode.prototype) {
      AudioNode.prototype.connect = function (destination) {
        if (!masterGainSet.has(this)) {
          const ctx = this && this.context;
          if (ctx && destination && destination === ctx.destination) {
            const master = ensureMasterGain(ctx);
            if (master) {
              const args = Array.prototype.slice.call(arguments);
              args[0] = master;
              origConnect.apply(this, args);
              return destination;
            }
          }
        }
        return origConnect.apply(this, arguments);
      };
    }

    if (origDisconnect && typeof AudioNode !== "undefined" && AudioNode.prototype) {
      AudioNode.prototype.disconnect = function (destination) {
        if (arguments.length > 0 && !masterGainSet.has(this)) {
          const ctx = this && this.context;
          if (ctx && destination && destination === ctx.destination) {
            const master = ctxMasterGains.get(ctx);
            if (master) {
              const args = Array.prototype.slice.call(arguments);
              args[0] = master;
              return origDisconnect.apply(this, args);
            }
          }
        }
        return origDisconnect.apply(this, arguments);
      };
    }

    const mediaProto =
      typeof HTMLMediaElement !== "undefined" ? HTMLMediaElement.prototype : null;
    const origVolumeDesc = mediaProto
      ? Object.getOwnPropertyDescriptor(mediaProto, "volume")
      : null;
    const origMutedDesc = mediaProto
      ? Object.getOwnPropertyDescriptor(mediaProto, "muted")
      : null;

    function trackMedia(el) {
      if (!el || typeof el !== "object") {
        return;
      }
      if (!logicalVolumes.has(el) && origVolumeDesc && origVolumeDesc.get) {
        try {
          logicalVolumes.set(el, origVolumeDesc.get.call(el));
        } catch {
          logicalVolumes.set(el, 1);
        }
      }
      if (!logicalMuted.has(el) && origMutedDesc && origMutedDesc.get) {
        try {
          logicalMuted.set(el, Boolean(origMutedDesc.get.call(el)));
        } catch {
          logicalMuted.set(el, false);
        }
      }
      if (!trackedMediaSet.has(el)) {
        trackedMediaSet.add(el);
        mediaRefs.push(typeof WeakRef === "function" ? new WeakRef(el) : { deref: () => el });
      }
    }

    function applyMedia(el) {
      if (!el) {
        return;
      }
      trackMedia(el);
      const lv = logicalVolumes.has(el) ? logicalVolumes.get(el) : 1;
      const lm = logicalMuted.has(el) ? logicalMuted.get(el) : false;
      const gain = getEffectiveGain();
      if (origVolumeDesc && origVolumeDesc.set) {
        try {
          origVolumeDesc.set.call(el, Math.min(1, Math.max(0, lv * gain)));
        } catch {}
      }
      if (origMutedDesc && origMutedDesc.set) {
        try {
          origMutedDesc.set.call(el, Boolean(lm || state.muted));
        } catch {}
      }
    }

    if (mediaProto && origVolumeDesc && origVolumeDesc.configurable !== false) {
      Object.defineProperty(mediaProto, "volume", {
        configurable: true,
        enumerable: origVolumeDesc.enumerable !== false,
        get() {
          trackMedia(this);
          return logicalVolumes.has(this)
            ? logicalVolumes.get(this)
            : origVolumeDesc.get.call(this);
        },
        set(value) {
          origVolumeDesc.set.call(this, value);
          const validated = origVolumeDesc.get ? origVolumeDesc.get.call(this) : Number(value);
          logicalVolumes.set(this, validated);
          trackMedia(this);
          applyMedia(this);
        },
      });
    }

    if (mediaProto && origMutedDesc && origMutedDesc.configurable !== false) {
      Object.defineProperty(mediaProto, "muted", {
        configurable: true,
        enumerable: origMutedDesc.enumerable !== false,
        get() {
          trackMedia(this);
          return logicalMuted.has(this)
            ? logicalMuted.get(this)
            : Boolean(origMutedDesc.get.call(this));
        },
        set(value) {
          logicalMuted.set(this, Boolean(value));
          trackMedia(this);
          applyMedia(this);
        },
      });
    }

    if (mediaProto && typeof mediaProto.play === "function") {
      const origPlay = mediaProto.play;
      mediaProto.play = function () {
        try {
          applyMedia(this);
        } catch {}
        return origPlay.apply(this, arguments);
      };
    }

    if (typeof g.Audio === "function") {
      const OrigAudio = g.Audio;
      try {
        g.Audio = new Proxy(OrigAudio, {
          construct(target, args, newTarget) {
            const audioEl = Reflect.construct(target, args, newTarget);
            try {
              applyMedia(audioEl);
            } catch {}
            return audioEl;
          },
        });
      } catch {}
    }

    function scanDocumentMedia() {
      if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") {
        return;
      }
      const elements = document.querySelectorAll("audio, video");
      for (let i = 0; i < elements.length; i += 1) {
        applyMedia(elements[i]);
      }
    }

    function applyAll() {
      for (const gainNode of masterGains) {
        applyGainToNode(gainNode);
      }
      for (let i = mediaRefs.length - 1; i >= 0; i -= 1) {
        const el = mediaRefs[i].deref();
        if (!el) {
          mediaRefs.splice(i, 1);
        } else {
          applyMedia(el);
        }
      }
      scanDocumentMedia();
    }

    if (typeof MutationObserver === "function" && typeof document !== "undefined") {
      const startObserver = () => {
        if (!document.documentElement) {
          return;
        }
        scanDocumentMedia();
        const observer = new MutationObserver((mutations) => {
          for (const mutation of mutations) {
            for (const node of mutation.addedNodes) {
              if (!node || node.nodeType !== 1) continue;
              if (node.tagName === "AUDIO" || node.tagName === "VIDEO") {
                applyMedia(node);
              } else if (typeof node.querySelectorAll === "function") {
                const nested = node.querySelectorAll("audio, video");
                for (let i = 0; i < nested.length; i += 1) {
                  applyMedia(nested[i]);
                }
              }
            }
          }
        });
        observer.observe(document.documentElement, { childList: true, subtree: true });
      };
      if (document.documentElement) {
        startObserver();
      } else if (typeof window !== "undefined") {
        window.addEventListener("DOMContentLoaded", startObserver, { once: true });
      }
    }

    const controller = {
      setAudio(volume, muted) {
        if (typeof volume === "number" && Number.isFinite(volume)) {
          state.volume = Math.min(100, Math.max(0, Math.round(volume)));
        }
        if (typeof muted === "boolean") {
          state.muted = muted;
        }
        applyAll();
      },
      getAudio() {
        return { volume: state.volume, muted: state.muted };
      },
    };

    try {
      Object.defineProperty(g, CONTROLLER_KEY, {
        value: controller,
        configurable: false,
        enumerable: false,
        writable: false,
      });
    } catch {
      g[CONTROLLER_KEY] = controller;
    }

    applyAll();
  })();`;
}

export function buildGameAudioInitScript(
  volume: number = 100,
  muted: boolean = false,
): string {
  return buildAudioHookScript(volume, muted);
}

export function buildSetGameAudioScript(
  volume: number,
  muted: boolean,
): string {
  return buildAudioHookScript(volume, muted);
}
