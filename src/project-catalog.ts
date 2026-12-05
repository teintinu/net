import type { Inventory } from "./inventory.ts";
import { exportProjectBackup } from "./project-backup.ts";
import {
  ProjectInputError,
  initialProjects,
  managedZoneForHostname,
  normalizePublicUrls,
  validateProjectInput,
  type ManagedProject,
  type ProjectInput,
} from "./projects.ts";

export class ProjectConflictError extends Error {
  status: number;

  constructor(message: string, status = 409) {
    super(message);
    this.name = "ProjectConflictError";
    this.status = status;
  }
}

const systemProjectIds = new Set(initialProjects.map((project) => project.id));

export function isSystemProject(id: string): boolean {
  return systemProjectIds.has(id);
}

function normalize(input: ProjectInput): ProjectInput {
  return validateProjectInput({
    ...input,
    // O DNS só é automático quando o hostname cai numa zona gerenciada.
    zone: input.zone?.trim() || managedZoneForHostname(input.hostname),
  });
}

/** Cria um projeto novo no catálogo (sempre kind "application"). */
export function createProject(
  inventory: Inventory,
  input: ProjectInput,
  now: () => Date = () => new Date(),
): ManagedProject {
  const validated = normalize(input);
  const projects = inventory.listProjects();
  if (projects.some((project) => project.id === validated.id)) {
    throw new ProjectConflictError(`Já existe um projeto com o identificador '${validated.id}'.`);
  }
  if (projects.some((project) => project.hostname === validated.hostname)) {
    throw new ProjectConflictError(`O hostname ${validated.hostname} já está em uso por outro projeto.`);
  }
  const timestamp = now().toISOString();
  const project: ManagedProject = {
    ...validated,
    kind: "application",
    status: "not-prepared",
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  inventory.saveProject(project);
  return project;
}

/** Altera hostname, imagem/recursos, env, portas e arquitetura do projeto. */
export function updateProject(
  inventory: Inventory,
  id: string,
  input: ProjectInput,
  now: () => Date = () => new Date(),
): ManagedProject {
  if (isSystemProject(id)) {
    throw new ProjectConflictError(
      "Os projetos auth e net são geridos pelo próprio app e não podem ser alterados aqui.",
      409,
    );
  }
  const current = inventory.getProject(id);
  if (!current) {
    throw new ProjectConflictError(`Projeto '${id}' não encontrado.`, 404);
  }
  const validated = normalize({ ...input, id: current.id });
  if (
    inventory.listProjects().some(
      (project) => project.id !== current.id && project.hostname === validated.hostname,
    )
  ) {
    throw new ProjectConflictError(`O hostname ${validated.hostname} já está em uso por outro projeto.`);
  }
  const project: ManagedProject = {
    ...current,
    ...validated,
    updatedAt: now().toISOString(),
  };
  inventory.saveProject(project);
  return project;
}

/**
 * Atualiza somente os metadados de deploy (repositório e URLs). É o caminho
 * usado também pelos projetos do sistema (auth e net), cujo restante do
 * cadastro é gerido pelo app. O deploy recusa projetos sem esses dados.
 */
export function updateProjectMetadata(
  inventory: Inventory,
  id: string,
  input: { repoUrl: string; urls: string },
  now: () => Date = () => new Date(),
): ManagedProject {
  const current = inventory.getProject(id);
  if (!current) {
    throw new ProjectConflictError(`Projeto '${id}' não encontrado.`, 404);
  }
  const repoUrl = input.repoUrl.trim().replace(/\.git$/, "");
  if (!/^https:\/\/\S+$/i.test(repoUrl) && !/^(?:git@|ssh:\/\/)\S+$/i.test(repoUrl)) {
    throw new ProjectInputError(
      "repoUrl",
      "Informe a URL do repositório GitHub (https://github.com/owner/repo). O deploy falha sem ela.",
    );
  }
  const urls = normalizePublicUrls(input.urls.split(";"), current.hostname);
  if (urls.length === 0) {
    throw new ProjectInputError(
      "urls",
      "Informe a URL principal do serviço (as extras são opcionais, separadas por ;). O deploy falha sem ela.",
    );
  }
  const project: ManagedProject = {
    ...current,
    repoUrl,
    urls,
    updatedAt: now().toISOString(),
  };
  inventory.saveProject(project);
  return project;
}

/**
 * Remove o projeto do catálogo, mas antes gera o backup criptografado com a
 * senha informada na hora (a senha não é persistida em lugar nenhum).
 */
export async function removeProjectWithBackup(
  inventory: Inventory,
  id: string,
  options: { confirmation: string; password: string },
  now: () => Date = () => new Date(),
): Promise<{ filename: string; bytes: Uint8Array }> {
  if (isSystemProject(id)) {
    throw new ProjectConflictError(
      "Os projetos auth e net são geridos pelo próprio app e não podem ser removidos aqui.",
      409,
    );
  }
  const project = inventory.getProject(id);
  if (!project) {
    throw new ProjectInputError("id", `Projeto '${id}' não encontrado.`);
  }
  if (options.confirmation.trim() !== project.id) {
    throw new ProjectInputError(
      "confirmation",
      `Digite o identificador '${project.id}' para confirmar a remoção.`,
    );
  }
  const backup = await exportProjectBackup(project, inventory, options.password, now);
  inventory.removeProject(id);
  return backup;
}
