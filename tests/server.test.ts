import { describe, expect, test } from "bun:test";
import { createServerHandler } from "../src/server.ts";
import type { Inventory } from "../src/inventory.ts";

function emptyInventory(): Inventory {
  return {
    addNode() {
      throw new Error("not used");
    },
    listNodes() {
      return [];
    },
    removeNode() {
      return false;
    },
    setNodeRole() {
      throw new Error("not used");
    },
    assignControlPlane() {
      throw new Error("not used");
    },
    close() {},
  };
}

describe("createServerHandler", () => {
  test("serves the API through the SPA handler and rejects unknown paths", async () => {
    const handler = createServerHandler(emptyInventory());
    const api = await handler(new Request("http://localhost/api/nodes"));
    expect(api.status).toBe(200);
    expect(await api.json()).toMatchObject({
      network: {
        total: 0,
        sshOnline: 0,
        sshOffline: 0,
      },
      nodes: [],
    });

    const missing = await handler(new Request("http://localhost/private.txt"));
    expect(missing.status).toBe(404);
  });

  test("does not cache rebuilt SPA assets across container updates", async () => {
    const handler = createServerHandler(emptyInventory());
    const response = await handler(new Request("http://localhost/app.js"));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-cache");
  });
});
