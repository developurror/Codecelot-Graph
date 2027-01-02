// Thin wrapper around the VS Code webview API.
// Outside VS Code there is no API, so the app falls back to demo data.
import type { WebviewMessage } from "../../../shared/src/types";

interface VsCodeApi {
  postMessage: (message: WebviewMessage) => void;
}

declare global {
  interface Window {
    acquireVsCodeApi?: () => VsCodeApi;
  }
}

// acquireVsCodeApi may only be called once, so keep the result.
let api: VsCodeApi | null | undefined;

export function getVsCodeApi(): VsCodeApi | null {
  if (api === undefined) {
    api = window.acquireVsCodeApi ? window.acquireVsCodeApi() : null;
  }
  return api;
}

export function postToHost(message: WebviewMessage): void {
  getVsCodeApi()?.postMessage(message);
}
