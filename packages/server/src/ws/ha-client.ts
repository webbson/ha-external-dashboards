import WebSocket from "ws";

export interface HAState {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
  last_changed: string;
  last_updated: string;
}

type StateChangedCallback = (entityId: string, newState: HAState) => void;
type EntityRemovedCallback = (entityId: string) => void;
type CustomEventCallback = (eventType: string, data: Record<string, unknown>) => void;

export class HAClient {
  private ws: WebSocket | null = null;
  private msgId = 0;
  private states = new Map<string, HAState>();
  private onStateChanged: StateChangedCallback | null = null;
  private onEntityRemoved: EntityRemovedCallback | null = null;
  private onHaEvent: CustomEventCallback | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private supervisorToken: string;
  private haUrl: string;
  private connected = false;
  private reconnectAttempts = 0;
  private _reconnectCount = 0;
  private _lastReconnectAt: string | null = null;
  private _lastMessageAt: string | null = null;

  constructor() {
    this.supervisorToken = process.env.SUPERVISOR_TOKEN ?? "";
    this.haUrl =
      process.env.HA_WS_URL ?? "ws://supervisor/core/websocket";
  }

  setOnStateChanged(cb: StateChangedCallback) {
    this.onStateChanged = cb;
  }

  setOnEntityRemoved(cb: EntityRemovedCallback) {
    this.onEntityRemoved = cb;
  }

  setOnHaEvent(cb: CustomEventCallback) {
    this.onHaEvent = cb;
  }

  getState(entityId: string): HAState | undefined {
    return this.states.get(entityId);
  }

  getAllStates(): Map<string, HAState> {
    return this.states;
  }

  isConnected(): boolean {
    return this.connected;
  }

  get reconnectCount(): number {
    return this._reconnectCount;
  }

  get lastReconnectAt(): string | null {
    return this._lastReconnectAt;
  }

  get lastMessageAt(): string | null {
    return this._lastMessageAt;
  }

  get entityCount(): number {
    return this.states.size;
  }

  async connect(): Promise<void> {
    if (!this.supervisorToken) {
      console.warn(
        "SUPERVISOR_TOKEN not set — HA WebSocket client disabled"
      );
      return;
    }

    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.haUrl);

      this.ws.on("open", () => {
        console.log("HA WebSocket connected");
      });

      this.ws.on("message", (data) => {
        this._lastMessageAt = new Date().toISOString();
        const msg = JSON.parse(data.toString());
        this.handleMessage(msg, resolve, reject);
      });

      this.ws.on("close", () => {
        console.log("HA WebSocket closed, reconnecting in 5s...");
        this.connected = false;
        this.scheduleReconnect();
      });

      this.ws.on("error", (err) => {
        console.error("HA WebSocket error:", err.message);
        if (!this.connected) {
          reject(err);
        }
      });
    });
  }

  private handleMessage(
    msg: Record<string, unknown>,
    resolve: () => void,
    reject: (err: Error) => void
  ) {
    switch (msg.type) {
      case "auth_required":
        this.send({
          type: "auth",
          access_token: this.supervisorToken,
        });
        break;

      case "auth_ok":
        this.connected = true;
        this.reconnectAttempts = 0;
        this.fetchStates();
        this.subscribeEvents();
        resolve();
        break;

      case "auth_invalid":
        reject(new Error("HA auth failed: " + msg.message));
        break;

      case "result":
        if (
          msg.success &&
          Array.isArray(msg.result) &&
          (msg.result as HAState[]).length > 0 &&
          "entity_id" in (msg.result as HAState[])[0]
        ) {
          // On reconnect, push what changed while disconnected to open displays
          const previous = this.states;
          this.states = new Map();
          for (const state of msg.result as HAState[]) {
            this.states.set(state.entity_id, state);
            const old = previous.get(state.entity_id);
            if (
              previous.size > 0 &&
              (!old ||
                old.state !== state.state ||
                JSON.stringify(old.attributes) !== JSON.stringify(state.attributes))
            ) {
              this.onStateChanged?.(state.entity_id, state);
            }
          }
          for (const entityId of previous.keys()) {
            if (!this.states.has(entityId)) this.onEntityRemoved?.(entityId);
          }
          console.log(`Loaded ${this.states.size} entity states from HA`);
        }
        break;

      case "event":
        this.handleEvent(msg);
        break;
    }
  }

  private handleEvent(msg: Record<string, unknown>) {
    const event = msg.event as {
      event_type: string;
      data: Record<string, unknown>;
    };
    if (!event?.event_type) return;

    if (event.event_type === "state_changed") {
      const data = event.data as { entity_id: string; old_state: HAState | null; new_state: HAState | null };
      if (!data?.entity_id) return;
      // HA sends new_state: null when an entity is removed or disabled
      if (!data.new_state) {
        this.states.delete(data.entity_id);
        this.onEntityRemoved?.(data.entity_id);
        return;
      }
      const { entity_id, old_state, new_state } = data;
      this.states.set(entity_id, new_state);

      // Skip forwarding if state value and attributes haven't changed
      if (
        old_state &&
        old_state.state === new_state.state &&
        JSON.stringify(old_state.attributes) ===
          JSON.stringify(new_state.attributes)
      ) {
        return;
      }

      this.onStateChanged?.(entity_id, new_state);
    } else {
      this.onHaEvent?.(event.event_type, event.data ?? {});
    }
  }

  private fetchStates() {
    this.send({ id: ++this.msgId, type: "get_states" });
  }

  private subscribeEvents() {
    this.send({
      id: ++this.msgId,
      type: "subscribe_events",
      event_type: "state_changed",
    });
    this.send({
      id: ++this.msgId,
      type: "subscribe_events",
      event_type: "external_dashboards_popup",
    });
  }

  async callService(
    domain: string,
    service: string,
    data: Record<string, unknown>
  ): Promise<void> {
    this.send({
      id: ++this.msgId,
      type: "call_service",
      domain,
      service,
      service_data: data,
    });
  }

  private send(msg: Record<string, unknown>) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private scheduleReconnect() {
    if (this.reconnectTimer) return;
    const delay = Math.min(5000 * Math.pow(2, this.reconnectAttempts), 60000);
    this.reconnectAttempts++;
    console.log(`HA reconnect in ${delay / 1000}s (attempt ${this.reconnectAttempts})`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._reconnectCount++;
      this._lastReconnectAt = new Date().toISOString();
      this.connect().catch((err) => {
        console.error("HA reconnect failed:", err.message);
      });
    }, delay);
  }

  close() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.ws?.close();
    this.ws = null;
    this.connected = false;
  }
}

export const haClient = new HAClient();
