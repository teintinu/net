import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createInventory } from "../src/inventory.ts";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true }),
  ));
});

async function createTestInventory() {
  const directory = await mkdtemp(join(tmpdir(), "kube-node-manager-"));
  temporaryDirectories.push(directory);
  return createInventory(join(directory, "state", "inventory.sqlite"));
}

describe("inventory", () => {
  test("adds, lists, changes role, and removes nodes", async () => {
    const inventory = await createTestInventory();
    try {
      const created = inventory.addNode({
        host: "node-1.example.com",
        user: "ubuntu",
        port: 22,
        role: "worker",
      });
      expect(created.host).toBe("node-1.example.com");
      expect(created).not.toHaveProperty("name");
      expect(inventory.listNodes()).toHaveLength(1);

      expect(inventory.setNodeRole("node-1.example.com", "control-plane").role).toBe("control-plane");
      expect(inventory.removeNode("node-1.example.com")).toBe(true);
      expect(inventory.removeNode("node-1.example.com")).toBe(false);
    } finally {
      inventory.close();
    }
  });

  test("persists inventory between connections", async () => {
    const directory = await mkdtemp(join(tmpdir(), "kube-node-manager-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "inventory.sqlite");
    const first = createInventory(path);
    first.addNode({
      host: "node1.example.com",
      user: "admin",
      port: 2222,
      role: "worker",
    });

    first.close();

    const second = createInventory(path);
    try {
      expect(second.listNodes()).toHaveLength(1);
    } finally {
      second.close();
    }
  });

  test("migrates the duplicated name column to hostname as the sole node identity", async () => {
    const directory = await mkdtemp(join(tmpdir(), "kube-node-manager-legacy-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "inventory.sqlite");
    const legacy = new Database(path);
    legacy.exec(`
      CREATE TABLE nodes (
        name TEXT PRIMARY KEY,
        host TEXT NOT NULL,
        user TEXT NOT NULL,
        port INTEGER NOT NULL,
        role TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO nodes VALUES (
        'legacy.example.com',
        'legacy.example.com',
        'root',
        22,
        'control-plane',
        'created',
        'updated'
      );
    `);
    legacy.close();

    const inventory = createInventory(path);
    try {
      expect(inventory.listNodes()).toEqual([{
        host: "legacy.example.com",
        user: "root",
        port: 22,
        role: "control-plane",
        createdAt: "created",
        updatedAt: "updated",
      }]);
      const migrated = new Database(path);
      try {
        expect(migrated.query<{ name: string }, []>("PRAGMA table_info(nodes)").all().map(({ name }) => name))
          .not.toContain("name");
      } finally {
        migrated.close();
      }
    } finally {
      inventory.close();
    }
  });

  test("atomically makes the previous control plane a worker", async () => {
    const inventory = await createTestInventory();
    try {
      inventory.addNode({
        host: "node-1.example.com",
        user: "admin",
        port: 22,
        role: "control-plane",
      });
      inventory.addNode({
        host: "node-2.example.com",
        user: "admin",
        port: 22,
        role: "worker",
      });

      expect(() => inventory.setNodeRole("node-2.example.com", "control-plane")).toThrow(
        "Rebaixe-o explicitamente",
      );
      inventory.assignControlPlane("node-2.example.com");
      expect(inventory.listNodes().find((node) => node.host === "node-1.example.com")?.role).toBe("worker");
      expect(inventory.listNodes().find((node) => node.host === "node-2.example.com")?.role).toBe("control-plane");
    } finally {
      inventory.close();
    }
  });
});
