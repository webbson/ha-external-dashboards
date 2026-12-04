import { describe, it, expect, vi } from "vitest";
import { HAClient, type HAState } from "../ws/ha-client.js";

const st = (entity_id: string, state: string): HAState => ({
  entity_id, state, attributes: {}, last_changed: "", last_updated: "",
});

function loadStates(client: HAClient, states: HAState[]) {
  (client as unknown as { handleMessage: (m: unknown, a: () => void, b: () => void) => void })
    .handleMessage({ type: "result", success: true, result: states }, () => {}, () => {});
}

describe("HAClient", () => {
  it("emits changes and removals when states are reloaded after a reconnect", () => {
    const client = new HAClient();
    const changed = vi.fn();
    const removed = vi.fn();
    client.setOnStateChanged(changed);
    client.setOnEntityRemoved(removed);

    loadStates(client, [st("light.a", "on"), st("sensor.gone", "1"), st("sensor.same", "5")]);
    expect(changed).not.toHaveBeenCalled(); // initial load is not a diff

    loadStates(client, [st("light.a", "off"), st("sensor.same", "5"), st("sensor.new", "2")]);
    expect(changed.mock.calls.map((c) => c[0]).sort()).toEqual(["light.a", "sensor.new"]);
    expect(removed.mock.calls.map((c) => c[0])).toEqual(["sensor.gone"]);
    expect(client.getState("sensor.gone")).toBeUndefined();
  });

  it("treats state_changed with new_state null as a removal", () => {
    const client = new HAClient();
    const removed = vi.fn();
    client.setOnEntityRemoved(removed);
    loadStates(client, [st("sensor.x", "1")]);
    (client as unknown as { handleEvent: (m: unknown) => void }).handleEvent({
      event: { event_type: "state_changed", data: { entity_id: "sensor.x", old_state: st("sensor.x", "1"), new_state: null } },
    });
    expect(removed).toHaveBeenCalledWith("sensor.x");
    expect(client.getState("sensor.x")).toBeUndefined();
  });
});
