import { describe, expect, test } from "bun:test";
import {
  ManagerImageError,
  buildManagerImage,
  containerPlatform,
  dockerEnvironment,
  managerImageCapability,
  resolveManagerImageConfig,
  type CommandRunner,
  type ManagerImageConfig,
  type ManagerImageProgress,
} from "../src/manager-image.ts";
import type { ManagedNode } from "../src/node.ts";

const now = () => new Date("2026-11-03T12:00:00.000Z");

const node: ManagedNode = {
  host: "cp.example.com",
  user: "root",
  port: 22,
  role: "control-plane",
  dnsRole: "none",
  systemInfo: {
    publicIpv4: "203.0.113.9",
    publicIpv4PeerHost: "peer",
    publicIpv4CheckedAt: now().toISOString(),
    publicIpv4Error: null,
    cpuCores: 2,
    memoryMiB: 4096,
    diskUsedGiB: 10,
    diskTotalGiB: 40,
    checkedAt: now().toISOString(),
    error: null,
  },
  createdAt: "",
  updatedAt: "",
};

const config: ManagerImageConfig = {
  contextPath: "/workspace",
  socketPath: "/var/run/docker.sock",
  image: "kube-node-manager:local",
};

const available = {
  available: true,
  image: config.image,
  contextPath: config.contextPath,
  reason: "",
};

const unavailable = {
  available: false,
  image: config.image,
  contextPath: null,
  reason: "O app não recebeu a pasta do projeto para construir a imagem do gerenciador.",
};

describe("manager image capability", () => {
  test("converte a arquitetura do nó para a plataforma do build", () => {
    expect(containerPlatform("x86_64\n")).toBe("linux/amd64");
    expect(containerPlatform("aarch64")).toBe("linux/arm64");
    expect(containerPlatform("armv7l")).toBe("linux/arm/v7");
    expect(containerPlatform("riscv64")).toBeNull();
  });


  test("só habilita o build quando o contexto e o socket estão presentes", () => {
    expect(resolveManagerImageConfig({})).toBeNull();
    const resolved = resolveManagerImageConfig({
      KUBE_NODE_MANAGER_BUILD_CONTEXT: "/workspace",
      KUBE_NODE_MANAGER_MANAGER_IMAGE: "custom:tag",
    });
    expect(resolved).toEqual({
      contextPath: "/workspace",
      socketPath: "/var/run/docker.sock",
      image: "custom:tag",
    });

    const present = new Set(["/workspace/Dockerfile", "/workspace/package.json", "/workspace/bun.lock", "/var/run/docker.sock"]);
    const exists = (path: string) => present.has(path);
    expect(managerImageCapability(config, exists)).toEqual(available);

    present.delete("/workspace/bun.lock");
    expect(managerImageCapability(config, exists)).toMatchObject({
      available: false,
      reason: "A pasta de build /workspace não contém bun.lock.",
    });

    present.add("/workspace/bun.lock");
    present.delete("/var/run/docker.sock");
    expect(managerImageCapability(config, exists)).toMatchObject({
      available: false,
      reason: "O socket do Docker (/var/run/docker.sock) não está montado no app.",
    });

    expect(managerImageCapability(null, exists)).toMatchObject({ available: false });
  });

  test("aponta o socket do host no ambiente do CLI", () => {
    expect(dockerEnvironment(config, { PATH: "/usr/bin" })).toEqual({
      PATH: "/usr/bin",
      DOCKER_HOST: "unix:///var/run/docker.sock",
    });
  });
});

describe("buildManagerImage", () => {
  test("constrói, importa, confirma no containerd e reinicia o deployment", async () => {
    const commands: string[][] = [];
    const imported: string[] = [];
    const progress: ManagerImageProgress[] = [];
    const scripts: string[] = [];
    const run: CommandRunner = async (command) => {
      commands.push(command);
      return { exitCode: 0, stdout: "build ok", stderr: "" };
    };

    const result = await buildManagerImage(node, {
      config,
      capability: available,
      run,
      importImage: async (_node, image) => {
        imported.push(image);
      },
      runCommandRemote: async (_node, script) => {
        scripts.push(script);
        return script.includes("deployment/manager") ? "MANAGER_RESTARTED=1" : "IMAGE_PRESENT";
      },
      now,
      onProgress: (update) => progress.push(update),
    });

    expect(commands).toEqual([
      ["docker", "build", "--provenance=false", "--progress=plain", "--tag", "kube-node-manager:local", "/workspace"],
      ["docker", "image", "inspect", "--format", "{{.Id}}", "kube-node-manager:local"],
    ]);
    expect(imported).toEqual(["kube-node-manager:local"]);
    expect(scripts).toHaveLength(3);
    expect(scripts[0]).toContain("uname -m");
    expect(scripts[1]).toContain("k3s ctr images ls");
    expect(scripts[2]).toContain("set image deployment/manager");
    expect(scripts[2]).toContain("RollingUpdate");
    expect(scripts[2]).toContain("maxUnavailable");
    expect(scripts[2]).toContain("rollout status");
    expect(result).toMatchObject({
      image: "kube-node-manager:local",
      imported: true,
      restarted: true,
      builtAt: now().toISOString(),
    });
    expect(progress.filter((update) => update.state === "completed")).toHaveLength(4);
  });

  test("constrói para a arquitetura do control plane", async () => {
    const commands: string[][] = [];
    await buildManagerImage(node, {
      config,
      capability: available,
      run: async (command) => {
        commands.push(command);
        return { exitCode: 0, stdout: command.includes("inspect") ? "sha256:abc" : "", stderr: "" };
      },
      importImage: async () => undefined,
      runCommandRemote: async (_node, script) =>
        script.includes("uname") ? "x86_64" : script.includes("deployment/manager") ? "MANAGER_RESTARTED=1" : "IMAGE_PRESENT",
    });

    expect(commands[0]).toEqual([
      "docker", "build", "--platform", "linux/amd64", "--provenance=false",
      "--progress=plain", "--tag", "kube-node-manager:local", "/workspace",
    ]);
  });

  test("pula o envio quando a imagem é idêntica à última importada", async () => {
    let imported = false;
    const progress: ManagerImageProgress[] = [];
    const result = await buildManagerImage(node, {
      config,
      capability: available,
      run: async (command) => command.includes("inspect")
        ? { exitCode: 0, stdout: "sha256:abc\n", stderr: "" }
        : { exitCode: 0, stdout: "", stderr: "" },
      importImage: async () => {
        imported = true;
      },
      runCommandRemote: async () => "IMAGE_PRESENT",
      lastImportedImageId: "sha256:abc",
      now,
      onProgress: (update) => progress.push(update),
    });

    expect(imported).toBe(false);
    expect(result).toMatchObject({
      image: "kube-node-manager:local",
      imageId: "sha256:abc",
      imported: false,
      restarted: false,
    });
    expect(progress.filter((update) => update.stepId === "image-import").at(-1)?.state).toBe("skipped");
    expect(progress.filter((update) => update.stepId === "image-restart").at(-1)?.state).toBe("skipped");
  });

  test("não valida a etapa quando o docker build falha", async () => {
    const error = await buildManagerImage(node, {
      config,
      capability: available,
      run: async () => ({ exitCode: 1, stdout: "", stderr: "passo 1\nfalha final do build" }),
      importImage: async () => {
        throw new Error("não deveria importar");
      },
      runCommandRemote: async () => {
        throw new Error("não deveria consultar o cluster");
      },
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ManagerImageError);
    expect((error as ManagerImageError).code).toBe("IMAGE_BUILD_FAILED");
    expect((error as ManagerImageError).message).toContain("docker build");
    expect((error as ManagerImageError).recovery).toContain("falha final do build");
  });

  test("recusa o build quando o app não tem Docker ou contexto", async () => {
    const error = await buildManagerImage(node, {
      config: null,
      capability: unavailable,
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ManagerImageError);
    expect((error as ManagerImageError).code).toBe("IMAGE_BUILD_UNAVAILABLE");
    expect((error as ManagerImageError).status).toBe(409);
  });

  test("falha quando a tag não aparece no containerd", async () => {
    const error = await buildManagerImage(node, {
      config,
      capability: available,
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      importImage: async () => undefined,
      runCommandRemote: async () => "IMAGE_MISSING",
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ManagerImageError);
    expect((error as ManagerImageError).code).toBe("IMAGE_VERIFY_FAILED");
  });

  test("considera concluído quando o deployment ainda não existe", async () => {
    const progress: ManagerImageProgress[] = [];
    const result = await buildManagerImage(node, {
      config,
      capability: available,
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      importImage: async () => undefined,
      runCommandRemote: async (_node, script) =>
        script.includes("deployment/manager") ? "MANAGER_ABSENT" : "IMAGE_PRESENT",
      now,
      onProgress: (update) => progress.push(update),
    });

    expect(result.restarted).toBe(false);
    expect(result.detail).toContain("importada no containerd");
    expect(progress.filter((update) => update.stepId === "image-restart").at(-1)?.state).toBe("skipped");
  });

  test("falha quando o deployment não fica pronto após o reinício", async () => {
    const error = await buildManagerImage(node, {
      config,
      capability: available,
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      importImage: async () => undefined,
      runCommandRemote: async (_node, script) =>
        script.includes("deployment/manager") ? "MANAGER_RESTARTED=0" : "IMAGE_PRESENT",
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ManagerImageError);
    expect((error as ManagerImageError).code).toBe("IMAGE_RESTART_FAILED");
  });
});
