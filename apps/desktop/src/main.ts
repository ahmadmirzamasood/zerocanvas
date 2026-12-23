/**
 * Electron main process for ZeroCanvas Desktop (P11-3).
 *
 * Launches the embedded loopback runtime (`apps/desktop-server`) bound strictly to `127.0.0.1`
 * on an ephemeral port with a per-launch random bearer token, registers an origin-checked IPC
 * handler for the preload bridge, and opens the ZeroCanvas web UI in a sandboxed BrowserWindow.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DESKTOP_IPC_BROWSER_SIGN_IN,
  DESKTOP_IPC_EMAIL_SIGN_IN_START,
  DESKTOP_IPC_EMAIL_SIGN_IN_WAIT,
  DESKTOP_IPC_GET_RUNTIME_CONFIG,
  desktopHealthResponseSchema,
  desktopSignInProviderSchema,
  redactLogs,
} from "@zerocanvas/protocol";
import {
  app,
  BrowserWindow,
  dialog,
  type IpcMainInvokeEvent,
  ipcMain,
  session,
  shell,
} from "electron";
import { type StartedSignIn, signInWithBrowser, startSignIn } from "./browser-sign-in.ts";
import {
  allowRuntimeInCsp,
  isSafeExternalUrl,
  isTrustedSenderOrigin,
  parseDesktopAppConfig,
} from "./config.ts";
import { type DesktopRuntimeHandle, launchDesktopRuntime } from "./runtime-supervisor.ts";

redactLogs();

const currentDir = dirname(fileURLToPath(import.meta.url));
const config = parseDesktopAppConfig(
  process.env,
  process.argv,
  currentDir,
  app.isPackaged ? process.resourcesPath : undefined,
);
// Two copies would run two runtimes over the same saved project access.
const firstInstance = config.smokeCheck || app.requestSingleInstanceLock();
if (!firstInstance) app.quit();

let runtime: DesktopRuntimeHandle | null = null;
let mainWindow: BrowserWindow | null = null;
let quitting = false;
let browserSignIn: AbortController | null = null;
let emailSignIn: { started: StartedSignIn; stop: AbortController } | null = null;

async function runSmokeCheck(handle: DesktopRuntimeHandle): Promise<void> {
  const { httpUrl, token, appOrigin } = handle.info;

  const authed = await fetch(`${httpUrl}/health`, {
    headers: { Authorization: `Bearer ${token}`, Origin: appOrigin },
  });
  if (authed.status !== 200) {
    throw new Error(`Smoke check expected 200 on /health, got ${authed.status}`);
  }
  desktopHealthResponseSchema.parse(await authed.json());

  const noAuth = await fetch(`${httpUrl}/health`, {
    headers: { Origin: appOrigin },
  });
  if (noAuth.status !== 401) {
    throw new Error(`Smoke check expected 401 without token, got ${noAuth.status}`);
  }

  const foreignOrigin = await fetch(`${httpUrl}/health`, {
    headers: { Authorization: `Bearer ${token}`, Origin: "https://evil.example" },
  });
  if (foreignOrigin.status !== 403) {
    throw new Error(`Smoke check expected 403 for foreign origin, got ${foreignOrigin.status}`);
  }

  const win = createMainWindow({ show: false });
  await win.loadURL("data:text/html;charset=utf-8,<title>ZeroCanvas Desktop Smoke</title>");
  win.destroy();
}

function createMainWindow(opts?: { show?: boolean }): BrowserWindow {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    show: opts?.show ?? true,
    title: "ZeroCanvas",
    webPreferences: {
      preload: join(currentDir, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  win.on("closed", () => {
    if (mainWindow === win) mainWindow = null;
  });

  return win;
}

/** Lets the ZeroCanvas app's own pages, and no others, call the loopback runtime. */
function allowRuntimeConnections(handle: DesktopRuntimeHandle): void {
  const runtimeOrigins = [new URL(handle.info.httpUrl).origin, new URL(handle.info.wsUrl).origin];
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    if (
      details.resourceType !== "mainFrame" ||
      !isTrustedSenderOrigin(details.url, config.appOrigin)
    ) {
      callback({});
      return;
    }
    const responseHeaders = Object.fromEntries(
      Object.entries(details.responseHeaders ?? {}).map(([name, values]) => [
        name,
        name.toLowerCase() === "content-security-policy"
          ? values.map((policy) => allowRuntimeInCsp(policy, runtimeOrigins))
          : values,
      ]),
    );
    callback({ responseHeaders });
  });
}

/** Opens the app in the window; if it can't be reached, offers to try again instead of closing. */
async function openApp(win: BrowserWindow): Promise<void> {
  for (;;) {
    try {
      await win.loadURL(config.appUrl);
      return;
    } catch (error) {
      if (win.isDestroyed()) return;
      // A redirect (to the sign-in page, for example) aborts the first load but isn't a failure.
      if (String(error).includes("ERR_ABORTED")) return;
      console.error("ZeroCanvas Desktop couldn't load the app:", error);
      const { response } = await dialog.showMessageBox(win, {
        type: "warning",
        title: "ZeroCanvas",
        message: "ZeroCanvas can't be reached",
        detail: "Check your internet connection, then try again.",
        buttons: ["Try again", "Quit"],
        defaultId: 0,
        cancelId: 1,
      });
      if (response === 1) {
        app.quit();
        return;
      }
    }
  }
}

async function shutdownRuntime(): Promise<void> {
  const active = runtime;
  runtime = null;
  if (active) {
    await active.stop();
  }
}

app.on("before-quit", (event) => {
  if (!runtime || quitting) return;
  quitting = true;
  event.preventDefault();
  void shutdownRuntime().finally(() => {
    app.exit(0);
  });
});

app.on("window-all-closed", () => {
  if (config.smokeCheck) return;
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0 && runtime && !config.smokeCheck) {
    mainWindow = createMainWindow();
    void openApp(mainWindow);
  }
});

function focusMainWindow(): void {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
}

app.on("second-instance", focusMainWindow);

// Electron fires `ready` after the main module finishes evaluating; never top-level-await it.
void app.whenReady().then(async () => {
  if (!firstInstance) return;
  try {
    runtime = await launchDesktopRuntime({
      serverEntryPath: config.serverEntryPath,
      appOrigin: config.appOrigin,
    });

    allowRuntimeConnections(runtime);

    ipcMain.handle(DESKTOP_IPC_GET_RUNTIME_CONFIG, (event) => {
      if (!runtime) {
        throw new Error("Desktop runtime is not running.");
      }
      if (!isTrustedSenderOrigin(event.senderFrame?.url, config.appOrigin)) {
        throw new Error("Untrusted origin cannot access desktop runtime credentials.");
      }
      return runtime.info;
    });

    const requireAppPage = (event: IpcMainInvokeEvent) => {
      if (!isTrustedSenderOrigin(event.senderFrame?.url, config.appOrigin)) {
        throw new Error("Untrusted origin cannot start a sign-in.");
      }
    };

    ipcMain.handle(DESKTOP_IPC_EMAIL_SIGN_IN_START, async (event) => {
      requireAppPage(event);
      emailSignIn?.stop.abort();
      const stop = new AbortController();
      const started = await startSignIn("email", { signal: stop.signal });
      emailSignIn = { started, stop };
      return started.path;
    });

    ipcMain.handle(DESKTOP_IPC_EMAIL_SIGN_IN_WAIT, async (event) => {
      requireAppPage(event);
      if (!emailSignIn) throw new Error("No email sign-in has started.");
      const result = await emailSignIn.started.result;
      focusMainWindow();
      return result;
    });

    ipcMain.handle(DESKTOP_IPC_BROWSER_SIGN_IN, async (event, rawProvider: unknown) => {
      requireAppPage(event);
      const provider = desktopSignInProviderSchema.parse(rawProvider);
      browserSignIn?.abort();
      browserSignIn = new AbortController();
      const result = await signInWithBrowser({
        appOrigin: config.appOrigin,
        provider,
        openExternal: (url) => shell.openExternal(url),
        signal: browserSignIn.signal,
      });
      focusMainWindow();
      return result;
    });

    if (config.smokeCheck) {
      await runSmokeCheck(runtime);
      process.stdout.write(`desktop-smoke-ok ${runtime.info.httpUrl}\n`);
      await shutdownRuntime();
      app.exit(0);
    } else {
      mainWindow = createMainWindow();
      await openApp(mainWindow);
    }
  } catch (error) {
    console.error("ZeroCanvas Desktop failed to start:", error);
    if (!config.smokeCheck) {
      dialog.showErrorBox(
        "ZeroCanvas couldn't start",
        "Close it and open it again. If that doesn't help, reinstall ZeroCanvas.",
      );
    }
    await shutdownRuntime();
    app.exit(1);
  }
});
