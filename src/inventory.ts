import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { chmodSync, mkdirSync } from "node:fs";
import { validateNodeInput, type ManagedNode, type NodeInput, type NodeRole } from "./node.ts";

export interface Inventory {
  addNode(input: NodeInput): ManagedNode;
  listNodes(): ManagedNode[];
  removeNode(host: string): boolean;
  setNodeRole(host: string, role: NodeRole): ManagedNode;
  assignControlPlane(host: string): ManagedNode;
  close(): void;
}

interface NodeRow {
  host: string;
  user: string;
  port: number;
  role: NodeRole;
  created_at: string;
  updated_at: string;
}

export function createInventory(
  databasePath = getDefaultDatabasePath(),
): Inventory {
  const directory = dirname(databasePath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const database = new Database(databasePath, { create: true });
  chmodSync(databasePath, 0o600);
  migrateLegacyNodeIdentity(database);
  database.exec(`
    CREATE TABLE IF NOT EXISTS nodes (
      host TEXT PRIMARY KEY,
      user TEXT NOT NULL,
      port INTEGER NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('control-plane', 'worker')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  database.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS one_control_plane
    ON nodes (role) WHERE role = 'control-plane'
  `);

  const insertNode = database.prepare(`
    INSERT INTO nodes (host, user, port, role, created_at, updated_at)
    VALUES ($host, $user, $port, $role, $createdAt, $updatedAt)
  `);
  const selectNodes = database.query<NodeRow, []>(`
    SELECT host, user, port, role, created_at, updated_at
    FROM nodes ORDER BY host
  `);
  const deleteNode = database.prepare("DELETE FROM nodes WHERE host = $host");
  const updateRole = database.prepare(`
    UPDATE nodes SET role = $role, updated_at = $updatedAt WHERE host = $host
  `);
  const selectNode = database.query<NodeRow, [string]>(`
    SELECT host, user, port, role, created_at, updated_at
    FROM nodes WHERE host = ?
  `);
  const selectOtherControlPlane = database.query<{ host: string }, [string]>(`
    SELECT host FROM nodes WHERE role = 'control-plane' AND host != ? LIMIT 1
  `);
  const assignControlPlaneTransaction = database.transaction((host: string) => {
    const target = selectNode.get(host);
    if (!target) {
      throw new Error(`Nó '${host}' não encontrado.`);
    }

    const now = new Date().toISOString();
    database
      .prepare(`
        UPDATE nodes SET role = 'worker', updated_at = $updatedAt
        WHERE role = 'control-plane' AND host != $host
      `)
      .run({ $host: host, $updatedAt: now });
    database
      .prepare(`
        UPDATE nodes SET role = 'control-plane', updated_at = $updatedAt
        WHERE host = $host
      `)
      .run({ $host: host, $updatedAt: now });

    const updatedNode = selectNode.get(host);
    if (!updatedNode) {
      throw new Error(`Nó '${host}' não encontrado após a alteração.`);
    }
    return mapRow(updatedNode);
  });

  function assertControlPlaneAvailable(host: string): void {
    const current = selectOtherControlPlane.get(host);
    if (current) {
      throw new Error(
        `O nó '${current.host}' já está marcado como control-plane. Rebaixe-o explicitamente antes de promover outro.`,
      );
    }
  }

  return {
    addNode(input) {
      const node = validateNodeInput(input);
      if (node.role === "control-plane") {
        assertControlPlaneAvailable(node.host);
      }
      const now = new Date().toISOString();
      insertNode.run({
        $host: node.host,
        $user: node.user,
        $port: node.port,
        $role: node.role,
        $createdAt: now,
        $updatedAt: now,
      });
      const savedNode = selectNode.get(node.host);
      if (!savedNode) {
        throw new Error(`O nó '${node.host}' não foi encontrado após o cadastro.`);
      }
      return mapRow(savedNode);
    },
    listNodes() {
      return selectNodes.all().map(mapRow);
    },
    removeNode(host) {
      const result = deleteNode.run({ $host: host });
      return result.changes > 0;
    },
    setNodeRole(host, role) {
      if (role !== "worker" && role !== "control-plane") {
        throw new Error("A função deve ser 'worker' ou 'control-plane'.");
      }
      if (role === "control-plane") {
        assertControlPlaneAvailable(host);
      }

      const result = updateRole.run({
        $host: host,
        $role: role,
        $updatedAt: new Date().toISOString(),
      });
      if (result.changes === 0) {
        throw new Error(`Nó '${host}' não encontrado.`);
      }

      const updatedNode = selectNode.get(host);
      if (!updatedNode) {
        throw new Error(`Nó '${host}' não encontrado após a alteração.`);
      }
      return mapRow(updatedNode);
    },
    assignControlPlane(host) {
      return assignControlPlaneTransaction(host);
    },
    close() {
      database.close();
    },
  };
}

function getDefaultDatabasePath(): string {
  const stateRoot =
    process.env.XDG_STATE_HOME ??
    join(homedir(), process.platform === "darwin" ? "Library/Application Support" : ".local/state");
  return join(stateRoot, "kube-node-manager", "inventory.sqlite");
}

function mapRow(row: NodeRow): ManagedNode {
  return {
    host: row.host,
    user: row.user,
    port: row.port,
    role: row.role,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function migrateLegacyNodeIdentity(database: Database): void {
  const columns = database.query<{ name: string }, []>("PRAGMA table_info(nodes)").all();
  if (!columns.some((column) => column.name === "name")) return;

  const migrate = database.transaction(() => {
    database.exec(`
      CREATE TABLE nodes_without_duplicate_name (
        host TEXT PRIMARY KEY,
        user TEXT NOT NULL,
        port INTEGER NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('control-plane', 'worker')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    database.exec(`
      INSERT INTO nodes_without_duplicate_name (host, user, port, role, created_at, updated_at)
      SELECT host, user, port, role, created_at, updated_at FROM nodes
    `);
    database.exec("DROP TABLE nodes");
    database.exec("ALTER TABLE nodes_without_duplicate_name RENAME TO nodes");
  });
  migrate();
}
