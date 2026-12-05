import { describe, expect, test } from "bun:test";
import { createMockInventory } from "./mock-inventory.ts";
import type { ProjectInput } from "../src/projects.ts";
import {
  ProjectConflictError,
  createProject,
  removeProjectWithBackup,
  updateProject,
} from "../src/project-catalog.ts";

const input: ProjectInput = {
  id: "condominio",
  hostname: "condominio.hoda5.com",
  name: "Condomínio",
  description: "Site da ecovila",
  repoUrl: "https://github.com/teintinu/condominio",
  urls: [],
  branch: "production",
  manifestPath: "deploy/kubernetes.yaml",
  authMode: "none",
  port: 8080,
  healthPath: "/health",
  zone: null,
};

const fixedNow = () => new Date("2026-11-03T12:00:00.000Z");

describe("project catalog", () => {
  test("cria projeto como aplicação e infere a zona gerenciada", () => {
    const inventory = createMockInventory();
    const project = createProject(inventory, input, fixedNow);
    expect(project).toMatchObject({
      id: "condominio",
      kind: "application",
      status: "not-prepared",
      zone: "hoda5.com",
      createdAt: "2026-11-03T12:00:00.000Z",
    });
    expect(inventory.getProject("condominio")?.hostname).toBe("condominio.hoda5.com");
  });

  test("recusa identificador e hostname duplicados", () => {
    const inventory = createMockInventory();
    createProject(inventory, input, fixedNow);
    expect(() => createProject(inventory, input, fixedNow)).toThrow(ProjectConflictError);
    expect(() => createProject(inventory, { ...input, id: "outro" }, fixedNow)).toThrow(ProjectConflictError);
  });

  test("altera o projeto preservando tipo, status e criação", () => {
    const inventory = createMockInventory();
    createProject(inventory, input, fixedNow);
    const updated = updateProject(
      inventory,
      "condominio",
      { ...input, hostname: "ecovila.hoda5.com", port: 3000, authMode: "optional" },
      () => new Date("2026-11-04T12:00:00.000Z"),
    );
    expect(updated).toMatchObject({
      hostname: "ecovila.hoda5.com",
      port: 3000,
      authMode: "optional",
      status: "not-prepared",
      kind: "application",
      createdAt: "2026-11-03T12:00:00.000Z",
      updatedAt: "2026-11-04T12:00:00.000Z",
    });
  });

  test("protege auth e net contra alteração e remoção", async () => {
    const inventory = createMockInventory();
    expect(() => updateProject(inventory, "net", input, fixedNow)).toThrow(ProjectConflictError);
    await expect(
      removeProjectWithBackup(inventory, "auth", { confirmation: "auth", password: "senha-bem-longa" }, fixedNow),
    ).rejects.toThrow(ProjectConflictError);
  });

  test("gera backup criptografado antes de remover", async () => {
    const inventory = createMockInventory();
    createProject(inventory, input, fixedNow);

    await expect(
      removeProjectWithBackup(inventory, "condominio", { confirmation: "errado", password: "senha-bem-longa" }, fixedNow),
    ).rejects.toThrow("condominio");
    expect(inventory.getProject("condominio")).not.toBeNull();

    await expect(
      removeProjectWithBackup(inventory, "condominio", { confirmation: "condominio", password: "curta" }, fixedNow),
    ).rejects.toThrow();
    expect(inventory.getProject("condominio")).not.toBeNull();

    const backup = await removeProjectWithBackup(
      inventory,
      "condominio",
      { confirmation: "condominio", password: "senha-bem-longa" },
      fixedNow,
    );
    expect(backup.filename).toBe("projeto-condominio-2026-11-03.knmbackup");
    expect(backup.bytes.byteLength).toBeGreaterThan(0);
    expect(inventory.getProject("condominio")).toBeNull();
  });
});
