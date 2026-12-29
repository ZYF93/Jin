/**
 * Renderer hardening (D14): sandboxed preload + strict CSP.
 * The renderer never fetches model APIs itself (main does), so prod CSP
 * allows only self, the jin-image: protocol, data/blob images (chat
 * attachments) and inline styles (React/shiki style attributes).
 * Scripts: 'self' only — no unsafe-inline/eval in production.
 * Dev (Vite HMR) additionally needs ws + unsafe-inline/eval for the
 * React refresh preamble; that relaxation is dev-only and explicit.
 */
export function rendererCsp(dev: boolean): string {
  const script = dev ? "'self' 'unsafe-inline' 'unsafe-eval'" : "'self'";
  const connect = dev ? "'self' ws: wss: http://localhost:* http://127.0.0.1:*" : "'self'";
  return [
    "default-src 'self'",
    `script-src ${script}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: jin-image:",
    "font-src 'self' data:",
    `connect-src ${connect}`,
    "media-src 'self' data: blob:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}
export interface RendererWebPreferences {
  preload: string;
  contextIsolation: true;
  nodeIntegration: false;
  sandbox: true;
  webSecurity: true;
  allowRunningInsecureContent: false;
  spellcheck: boolean;
}
export function rendererWebPreferences(preload: string): RendererWebPreferences {
  return {
    preload,
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    spellcheck: true,
  };
}
/** True when a navigation target stays inside the app (dev server or file). */
export function isAppNavigation(url: string, devServerUrl?: string | null): boolean {
  if (url.startsWith("file://")) return true;
  if (devServerUrl) {
    try {
      return new URL(url).origin === new URL(devServerUrl).origin;
    } catch {
      return false;
    }
  }
  return false;
}
