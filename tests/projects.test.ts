import { describe, expect, test } from "bun:test";
import {
  ProjectInputError,
  managedZoneForHostname,
  projectStatusFromPublicationState,
  validateProjectInput,
  type ProjectInput,
} from "../src/projects.ts";

describe("projectStatusFromPublicationState", () => {
  test("marca pronto somente quando a publicação foi confirmada", () => {
    expect(projectStatusFromPublicationState("published")).toBe("ready");
  });

  test("mostra em andamento enquanto a publicação converge", () => {
    for (const state of ["waiting-dns", "waiting-registrar", "waiting-image", "deploying", "waiting-certificate", "waiting-health"]) {
      expect(projectStatusFromPublicationState(state)).toBe("preparing");
    }
  });

  test("distingue falha de projeto nunca preparado", () => {
    expect(projectStatusFromPublicationState("failed")).toBe("failed");
    expect(projectStatusFromPublicationState(undefined)).toBe("not-prepared");
    expect(projectStatusFromPublicationState(null)).toBe("not-prepared");
  });
});

describe("validateProjectInput", () => {
  const base: ProjectInput = {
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

  test("normaliza hostname, repositório e zona", () => {
    const validated = validateProjectInput({
      ...base,
      hostname: "Condominio.Hoda5.com.",
      repoUrl: "https://github.com/teintinu/condominio.git",
    });
    expect(validated.hostname).toBe("condominio.hoda5.com");
    expect(validated.repoUrl).toBe("https://github.com/teintinu/condominio");
    expect(managedZoneForHostname(validated.hostname)).toBe("hoda5.com");
  });

  test("recusa identificador, hostname e caminho inválidos", () => {
    expect(() => validateProjectInput({ ...base, id: "condominio_x" })).toThrow(ProjectInputError);
    expect(validateProjectInput({ ...base, id: "Condominio" }).id).toBe("condominio");
    expect(() => validateProjectInput({ ...base, hostname: "http://condominio.hoda5.com" })).toThrow(
      ProjectInputError,
    );
    expect(() => validateProjectInput({ ...base, manifestPath: "/etc/passwd.yaml" })).toThrow(
      ProjectInputError,
    );
    expect(() => validateProjectInput({ ...base, branch: "production..x" })).toThrow(ProjectInputError);
    expect(() => validateProjectInput({ ...base, port: 70000 })).toThrow(ProjectInputError);
  });

  test("exige autenticação válida e zona coerente com o hostname", () => {
    expect(() => validateProjectInput({ ...base, authMode: "sim" as ProjectInput["authMode"] })).toThrow(
      ProjectInputError,
    );
    expect(() => validateProjectInput({ ...base, zone: "teintinu.com" })).toThrow(ProjectInputError);
  });

  test("exige o contrato fixo de /health e /ready em todo projeto", () => {
    for (const healthPath of ["/", "/ready", "/realms/master", "/health/live"]) {
      expect(() => validateProjectInput({ ...base, healthPath })).toThrow(ProjectInputError);
    }
    expect(validateProjectInput({ ...base, healthPath: "/health" }).healthPath).toBe("/health");
  });
});
