/**
 * Minimal Electron preload bridge for ZeroCanvas Desktop (P11-3).
 *
 * Runs with `contextIsolation: true` and `sandbox: true`. Exposes only a narrow, read-only
 * handle on `window.zerocanvasDesktop` so `apps/web` / `packages/editor` can discover the
 * loopback runtime URL and per-launch bearer token via origin-checked IPC.
 */
import {
  DESKTOP_BRIDGE_VERSION,
  DESKTOP_IPC_GET_RUNTIME_CONFIG,
  type DesktopBridgeInfo,
  desktopBridgeInfoSchema,
} from "@zerocanvas/protocol";
import { contextBridge, ipcRenderer } from "electron";

export type ZeroCanvasDesktopBridge = {
  readonly version: typeof DESKTOP_BRIDGE_VERSION;
  getRuntimeConfig: () => Promise<DesktopBridgeInfo>;
};

const bridge: ZeroCanvasDesktopBridge = Object.freeze({
  version: DESKTOP_BRIDGE_VERSION,
  getRuntimeConfig: async (): Promise<DesktopBridgeInfo> => {
    const raw: unknown = await ipcRenderer.invoke(DESKTOP_IPC_GET_RUNTIME_CONFIG);
    return desktopBridgeInfoSchema.parse(raw);
  },
});

contextBridge.exposeInMainWorld("zerocanvasDesktop", bridge);
