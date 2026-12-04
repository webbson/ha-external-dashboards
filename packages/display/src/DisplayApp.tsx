import { useEffect, useState, useCallback, useRef, useMemo, Component } from "react";
import type { ReactNode, ErrorInfo } from "react";
import { DashboardRenderer } from "./runtime/DashboardRenderer.js";
import { PopupOverlay } from "./runtime/PopupOverlay.js";
import { DialogOverlay } from "./runtime/DialogOverlay.js";
import { BlackoutOverlay } from "./runtime/BlackoutOverlay.js";
import { ConnectionBanner } from "./runtime/ConnectionBanner.js";
import { DisplayClient } from "./ws/DisplayClient.js";
import type { EntityState } from "./template/engine.js";
import { setDerivedEntityHandler } from "./template/engine.js";
import { resolveIcons, extractIconNames, getIconPath } from "./icons/icon-resolver.js";
import { ensureUPlot } from "./uplot-loader.js";
import { ensureMarked } from "./marked-loader.js";
import { ensureMapLibreGL } from "./maplibre-loader.js";

interface DashboardConfig {
  dashboard: {
    id: number;
    name: string;
    slug: string;
    accessKey: string;
    accessMode: string;
    interactiveMode: boolean;
    maxWidth?: string | null;
    padding?: string | null;
    globalStyles: Record<string, string>;
    standardVariables?: Record<string, string>;
    fontDeclarations?: FontDeclaration[];
    layoutSwitchMode: "tabs" | "auto-rotate";
    layoutRotateInterval: number;
    blackoutEntity?: string | null;
    blackoutStartTime?: string | null;
    blackoutEndTime?: string | null;
  };
  layouts: DashboardLayout[];
  components: Record<number, ComponentDef>;
}

interface DashboardLayout {
  id: number;
  layoutId: number;
  sortOrder: number;
  label: string | null;
  icon: string | null;
  visibilityRules?: { entityId: string; attribute?: string; operator: string; value: string }[] | null;
  hideInTabBar?: boolean | null;
  autoReturn?: boolean | null;
  autoReturnDelay?: number | null;
  layout: {
    structure: {
      gridTemplate: string;
      regions: { id: string; label: string; gridArea: string }[];
    };
  };
  instances: ComponentInstance[];
}

interface ComponentInstance {
  id: number;
  componentId: number;
  regionId: string;
  sortOrder: number;
  parameterValues: Record<string, string | number | boolean>;
  entityBindings: Record<string, string | string[]>;
  visibilityRules: {
    entityId: string;
    attribute?: string;
    operator: string;
    value: string;
  }[];
  parentInstanceId: number | null;
}

interface ComponentDef {
  id: number;
  template: string;
  styles: string;
  isContainer: boolean;
  containerConfig: { type: string; rotateInterval?: number } | null;
  parameterDefs?: string | { name: string; default?: string | number | boolean }[];
}

type FontSource =
  | { type: "asset"; assetId: number; fileName: string }
  | { type: "url"; url: string }
  | { type: "stylesheet"; url: string };

interface FontDeclaration {
  id: string;
  name: string;
  sources: FontSource[];
}

function injectThemeFonts(declarations: FontDeclaration[]): () => void {
  const injected: HTMLElement[] = [];
  const cssVarNames: string[] = [];

  for (const decl of declarations) {
    const slug =
      decl.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "") || "font";
    const cssVar = `--db-font-${slug}`;

    for (const src of decl.sources) {
      if (src.type === "stylesheet") {
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = src.url;
        link.dataset.dbFont = "1";
        document.head.appendChild(link);
        injected.push(link);
      }
    }

    const fileSources = decl.sources.filter(
      (s): s is Extract<FontSource, { type: "asset" | "url" }> =>
        s.type === "asset" || s.type === "url"
    );
    if (fileSources.length > 0) {
      const formatFromUrl = (url: string) => {
        const l = url.toLowerCase();
        if (l.includes(".woff2")) return "woff2";
        if (l.includes(".woff")) return "woff";
        if (l.includes(".ttf")) return "truetype";
        if (l.includes(".otf")) return "opentype";
        return "woff2";
      };
      const srcParts = fileSources.map((s) => {
        const url = s.type === "asset" ? `/assets/${s.fileName}` : s.url;
        return `url('${url}') format('${formatFromUrl(url)}')`;
      });
      const style = document.createElement("style");
      style.textContent = `@font-face { font-family: "${decl.name}"; src: ${srcParts.join(", ")}; }`;
      style.dataset.dbFont = "1";
      document.head.appendChild(style);
      injected.push(style);
    }

    document.documentElement.style.setProperty(cssVar, `"${decl.name}"`);
    cssVarNames.push(cssVar);
  }

  return () => {
    for (const el of injected) el.remove();
    for (const prop of cssVarNames) {
      document.documentElement.style.removeProperty(prop);
    }
  };
}

interface PopupData {
  id: number;
  content: { type: string; body?: string; mediaUrl?: string };
  timeout: number;
}

interface HAGlobal {
  callService: (domain: string, service: string, data: Record<string, unknown>) => void;
  openDialog: (type: string, props: Record<string, unknown>) => void;
  closeDialog: () => void;
}

declare global {
  interface Window {
    __ha?: HAGlobal;
  }
}

class ErrorBoundary extends Component<{ children: ReactNode }, { error: string | null }> {
  state = { error: null as string | null };
  static getDerivedStateFromError(err: Error) {
    return { error: err.message };
  }
  componentDidCatch(err: Error, info: ErrorInfo) {
    console.error("[Display] Render error:", err, info.componentStack);
  }
  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 24, color: "#f55", background: "#0a0a1a", fontFamily: "system-ui" }}>
          <div style={{ fontSize: 18, marginBottom: 8 }}>Dashboard render error</div>
          <pre style={{ opacity: 0.7, whiteSpace: "pre-wrap" }}>{this.state.error}</pre>
        </div>
      );
    }
    return this.props.children;
  }
}

function getSlugFromUrl(): string | null {
  const match = window.location.pathname.match(/^\/d\/([^/]+)/);
  return match ? match[1] : null;
}

export function DisplayApp() {
  const [config, setConfig] = useState<DashboardConfig | null>(null);
  const [entities, setEntities] = useState<Record<string, EntityState>>({});
  const [globExpansions, setGlobExpansions] = useState<Record<string, string[]>>({});
  const [popup, setPopup] = useState<PopupData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [needsAuth, setNeedsAuth] = useState(false);
  const [password, setPassword] = useState("");
  const [dialogState, setDialogState] = useState<{ type: string; props: Record<string, unknown> } | null>(null);
  const [switchLayoutMsg, setSwitchLayoutMsg] = useState<{ layoutId: number; autoReturn?: boolean; autoReturnDelay?: number } | null>(null);
  const [wsClient, setWsClient] = useState<DisplayClient | null>(null);
  const clientRef = useRef<DisplayClient | null>(null);

  const slug = getSlugFromUrl();

  const loadConfig = useCallback(async () => {
    if (!slug) {
      setError("No dashboard slug in URL");
      return;
    }

    try {
      const res = await fetch(`/api/display/${slug}`);
      if (res.status === 401) {
        // Try auto-login via ?p= query parameter
        const urlParams = new URLSearchParams(window.location.search);
        const qp = urlParams.get("p");
        if (qp) {
          // Strip password from URL immediately
          urlParams.delete("p");
          const cleanUrl = urlParams.toString()
            ? `${window.location.pathname}?${urlParams.toString()}`
            : window.location.pathname;
          window.history.replaceState({}, "", cleanUrl);

          const loginRes = await fetch(`/d/${slug}/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ password: qp }),
          });
          if (loginRes.ok) {
            // Cookie is set — retry config load via recursive call
            return loadConfig();
          }
        }
        setNeedsAuth(true);
        return;
      }
      if (!res.ok) {
        setError(`Failed to load dashboard: ${res.status}`);
        return;
      }
      const data = (await res.json()) as DashboardConfig;

      // Pre-resolve icons before first render
      const iconNames: string[] = [];
      // Layout tab icons
      for (const layout of data.layouts) {
        if (layout.icon) iconNames.push(layout.icon);
      }
      // Icons used in component templates
      const templates = Object.values(data.components).map((c) => c.template);
      iconNames.push(...extractIconNames(templates));
      if (iconNames.length > 0) {
        await resolveIcons(iconNames);
      }

      // Lazy-load uPlot if any component template uses it
      const needsUPlot = templates.some((t) => t.includes("uPlot"));
      if (needsUPlot) {
        await ensureUPlot();
      }

      // Lazy-load marked if any component template uses it
      const needsMarked = templates.some((t) => t.includes("markdownToHtml") || t.includes("__markedLib"));
      if (needsMarked) {
        await ensureMarked();
      }

      // Lazy-load MapLibre GL if any component template uses it
      const needsMapLibre = templates.some((t) => t.includes("maplibregl"));
      if (needsMapLibre) {
        await ensureMapLibreGL();
      }

      setConfig(data);
      setNeedsAuth(false);
    } catch (err) {
      setError(`Failed to load: ${(err as Error).message}`);
    }
  }, [slug]);

  useEffect(() => {
    loadConfig();
  }, [loadConfig]);

  // Inject standard variables as CSS custom properties
  useEffect(() => {
    if (!config?.dashboard.standardVariables) return;

    const vars = config.dashboard.standardVariables;
    const defaults: Record<string, string> = {
      componentBg: "transparent",
      fontColor: "#ffffff",
      fontColorSecondary: "#aaaaaa",
      accentColor: "#1890ff",
      fontFamily: "inherit",
      fontSize: "16px",
      borderStyle: "none",
      borderRadius: "0px",
      componentPadding: "0px",
      componentGap: "0px",
      backgroundColor: "#000000",
      tabBarBg: "transparent",
      tabBarColor: "rgba(255,255,255,0.6)",
      tabBarActiveColor: "#ffffff",
      tabBarActiveBg: "rgba(255,255,255,0.15)",
      tabBarFontSize: "14px",
    };
    const cssMap: Record<string, string> = {
      componentBg: "--db-component-bg",
      fontColor: "--db-font-color",
      fontColorSecondary: "--db-font-color-secondary",
      accentColor: "--db-accent-color",
      fontFamily: "--db-font-family",
      fontSize: "--db-font-size",
      borderStyle: "--db-border-style",
      borderRadius: "--db-border-radius",
      componentPadding: "--db-component-padding",
      componentGap: "--db-component-gap",
      backgroundColor: "--db-background-color",
      tabBarBg: "--db-tab-bar-bg",
      tabBarColor: "--db-tab-bar-color",
      tabBarActiveColor: "--db-tab-bar-active-color",
      tabBarActiveBg: "--db-tab-bar-active-bg",
      tabBarFontSize: "--db-tab-bar-font-size",
    };

    const merged = { ...defaults, ...vars };
    const root = document.documentElement;
    for (const [key, cssProp] of Object.entries(cssMap)) {
      root.style.setProperty(cssProp, merged[key] ?? defaults[key]);
    }

    // Apply background
    const bgType = (vars.backgroundType as string) || "color";
    if (bgType === "image" && vars.backgroundImage) {
      document.body.style.backgroundColor = "";
      document.body.style.backgroundImage = `url(/assets/${vars.backgroundImage})`;
      document.body.style.backgroundSize = "cover";
      document.body.style.backgroundPosition = "center";
    } else {
      document.body.style.backgroundImage = "";
      document.body.style.backgroundColor = `var(--db-background-color)`;
    }

    return () => {
      for (const cssProp of Object.values(cssMap)) {
        root.style.removeProperty(cssProp);
      }
      document.body.style.backgroundImage = "";
      document.body.style.backgroundColor = "";
    };
  }, [config]);

  // Inject font declarations as @font-face rules, <link> tags, and CSS vars
  useEffect(() => {
    const decls = config?.dashboard.fontDeclarations ?? [];
    if (decls.length === 0) return;
    return injectThemeFonts(decls);
  }, [config]);

  // 401 recovery: if any /api/* fetch returns 401, reload to re-auth
  useEffect(() => {
    if (!config) return;
    const originalFetch = window.fetch;
    window.fetch = async (...args) => {
      const res = await originalFetch(...args);
      if (res.status === 401) {
        const url = typeof args[0] === "string" ? args[0] : (args[0] as Request).url;
        if (url.startsWith("/api/")) {
          window.location.reload();
        }
      }
      return res;
    };
    return () => {
      window.fetch = originalFetch;
    };
  }, [config]);

  // Connect WebSocket once config is loaded
  useEffect(() => {
    if (!config) return;

    const client = new DisplayClient(
      config.dashboard.slug,
      config.dashboard.accessKey
    );

    client.onStateChanged((entityId, state) => {
      // Resolve entity icon if not already cached
      const icon = state.attributes?.icon as string | undefined;
      if (icon && !getIconPath(icon.replace(":", "-"))) {
        resolveIcons([icon]).then(() => {
          // Trigger re-render after icon is resolved
          setEntities((prev) => ({ ...prev, [entityId]: { ...state } }));
        });
      }
      setEntities((prev) => ({ ...prev, [entityId]: state }));
    });

    client.on("entity_removed", (msg) => {
      const entityId = msg.entity_id as string;
      setEntities((prev) => {
        if (!(entityId in prev)) return prev;
        const { [entityId]: _removed, ...rest } = prev;
        return rest;
      });
    });

    client.onReload(() => {
      window.location.reload();
    });

    client.onPopup((msg) => {
      setPopup(msg as unknown as PopupData);
    });

    client.onGlobExpansions((expansions) => {
      setGlobExpansions(expansions);
    });

    client.on("switch_layout", (msg) => {
      setSwitchLayoutMsg({
        layoutId: msg.layoutId as number,
        autoReturn: msg.autoReturn as boolean | undefined,
        autoReturnDelay: msg.autoReturnDelay as number | undefined,
      });
    });

    // Subscribe to derived entities (from deriveEntity helper) on demand.
    // Clear requestedEntities on each (re)connect so derived entities are
    // re-subscribed after a reconnect — the previous connection's server-side
    // subscriptions are gone and subscribeEntities may have silently dropped
    // messages if the WS wasn't OPEN yet on the first attempt.
    const requestedEntities = new Set<string>();
    client.on("open", () => {
      requestedEntities.clear();
    });
    setDerivedEntityHandler((entityIds) => {
      const newIds = entityIds.filter((id) => !requestedEntities.has(id));
      if (newIds.length === 0) return;
      newIds.forEach((id) => requestedEntities.add(id));
      client.subscribeEntities(newIds);
    });

    client.connect();
    clientRef.current = client;
    setWsClient(client);

    if (config.dashboard.interactiveMode) {
      window.__ha = {
        callService: (domain: string, service: string, data: Record<string, unknown>) => {
          client.callService(domain, service, data);
        },
        openDialog: (type: string, props: Record<string, unknown>) => {
          setDialogState({ type, props });
        },
        closeDialog: () => {
          setDialogState(null);
        },
      };
    }

    return () => {
      window.__ha = undefined;
      setDerivedEntityHandler(null);
      client.close();
      clientRef.current = null;
      setWsClient(null);
    };
  }, [config]);

  const handleLogin = async () => {
    if (!slug) return;
    const res = await fetch(`/d/${slug}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password }),
    });
    if (res.ok) {
      loadConfig();
    } else {
      setError("Invalid password");
    }
  };

  if (error && !needsAuth) {
    return (
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          height: "100vh",
          color: "#f55",
          background: "#0a0a1a",
          fontFamily: "system-ui",
        }}
      >
        {error}
      </div>
    );
  }

  if (needsAuth) {
    return (
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          height: "100vh",
          background: "#0a0a1a",
          color: "#eee",
          fontFamily: "system-ui",
          gap: 12,
        }}
      >
        <div style={{ fontSize: 18, marginBottom: 8 }}>
          Dashboard requires authentication
        </div>
        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && handleLogin()}
          placeholder="Password"
          style={{
            padding: "8px 16px",
            fontSize: 16,
            borderRadius: 4,
            border: "1px solid #444",
            background: "#1a1a2e",
            color: "#fff",
          }}
        />
        <button
          onClick={handleLogin}
          style={{
            padding: "8px 24px",
            fontSize: 16,
            borderRadius: 4,
            border: "none",
            background: "#4fc3f7",
            color: "#000",
            cursor: "pointer",
          }}
        >
          Login
        </button>
        {error && <div style={{ color: "#f55" }}>{error}</div>}
      </div>
    );
  }

  const globalStyles = useMemo(
    () => ({
      ...config?.dashboard.standardVariables,
      ...config?.dashboard.globalStyles,
    }),
    [config]
  );

  if (!config) {
    return (
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          height: "100vh",
          background: "#0a0a1a",
          color: "#aaa",
        }}
      >
        Loading...
      </div>
    );
  }

  return (
    <div
      style={{
        width: "100vw",
        height: "100vh",
        color: "#eee",
        fontFamily: "system-ui, sans-serif",
        overflow: "hidden",
      }}
    >
      <ErrorBoundary>
        <DashboardRenderer
          dashboardLayouts={config.layouts}
          components={config.components}
          entities={entities}
          globalStyles={globalStyles}
          globExpansions={globExpansions}
          maxWidth={config.dashboard.maxWidth}
          padding={config.dashboard.padding}
          layoutSwitchMode={config.dashboard.layoutSwitchMode}
          layoutRotateInterval={config.dashboard.layoutRotateInterval}
          switchLayoutMsg={switchLayoutMsg}
          onSwitchLayoutHandled={() => setSwitchLayoutMsg(null)}
        />
      </ErrorBoundary>
      <ConnectionBanner client={wsClient} interactive={config.dashboard.interactiveMode} />
      <BlackoutOverlay
        blackoutEntity={config.dashboard.blackoutEntity}
        blackoutStartTime={config.dashboard.blackoutStartTime}
        blackoutEndTime={config.dashboard.blackoutEndTime}
        entities={entities}
      />
      <PopupOverlay popup={popup} onDismiss={() => setPopup(null)} />
      <DialogOverlay
        dialogState={dialogState}
        onClose={() => setDialogState(null)}
        entities={entities}
        callService={(domain, service, data) => clientRef.current?.callService(domain, service, data)}
      />
    </div>
  );
}
