import { encryptBackupPayload } from "./backup.ts";
import type { Inventory } from "./inventory.ts";
import type { ManagedProject } from "./projects.ts";

export interface ProjectBackupBundle {
  version: 1;
  kind: "project";
  createdAt: string;
  project: ManagedProject;
  dns: {
    policy: ReturnType<Inventory["getProjectDnsPolicy"]> | null;
    status: ReturnType<Inventory["getProjectDnsStatus"]>;
    history: ReturnType<Inventory["listProjectDnsHistory"]>;
  };
  secrets: Record<string, string>;
  settings: Record<string, string>;
}

const projectSecretPrefix = "project:";

/** Segredos e ajustes que pertencem ao projeto (prefixados para não vazar). */
export function projectScopedSettings(projectId: string): string[] {
  return [
    `${projectSecretPrefix}${projectId}:env`,
    `${projectSecretPrefix}${projectId}:architecture`,
  ];
}

/**
 * Backup criptografado de UM projeto, gerado antes da remoção. A senha nunca é
 * armazenada: sem ela o bundle não pode ser aberto.
 */
export async function exportProjectBackup(
  project: ManagedProject,
  inventory: Inventory,
  password: string,
  now: () => Date = () => new Date(),
): Promise<{ bytes: Uint8Array; filename: string }> {
  const secrets: Record<string, string> = {};
  for (const name of projectScopedSettings(project.id)) {
    const value = inventory.getTsigSecret(name);
    if (value) secrets[name] = value;
  }
  const settings: Record<string, string> = {};
  for (const key of projectScopedSettings(project.id)) {
    const value = inventory.getSetting(key);
    if (value) settings[key] = value;
  }
  const bundle: ProjectBackupBundle = {
    version: 1,
    kind: "project",
    createdAt: now().toISOString(),
    project,
    dns: {
      policy: inventory.getProjectDnsPolicy(project.id),
      status: inventory.getProjectDnsStatus(project.id),
      history: inventory.listProjectDnsHistory(project.id),
    },
    secrets,
    settings,
  };
  const bytes = await encryptBackupPayload(bundle, password);
  const stamp = bundle.createdAt.slice(0, 10);
  return { bytes, filename: `projeto-${project.id}-${stamp}.knmbackup` };
}
