import { describe, expect, test } from "bun:test";
import { detectRuntimeContext } from "../src/runtime-context.ts";

describe("detectRuntimeContext", () => {
  test("assume console local quando nenhuma variável do Kubernetes existe", () => {
    expect(detectRuntimeContext({})).toEqual({
      kind: "local",
      schedulersEnabled: true,
      label: "local",
      webLabel: "Web app local",
      description: "Executando como console local",
    });
  });

  test("detecta pod no cluster pela variável injetada pelo kubelet", () => {
    expect(detectRuntimeContext({ KUBERNETES_SERVICE_HOST: "10.43.0.1" })).toEqual({
      kind: "kubernetes",
      schedulersEnabled: true,
      label: "cluster",
      webLabel: "Web app no cluster",
      description: "Executando como pod no Kubernetes",
    });
  });

  test("aceita sobreposição explícita do runtime", () => {
    expect(detectRuntimeContext({ KUBE_NODE_MANAGER_RUNTIME: "kubernetes" }).kind).toBe("kubernetes");
    expect(
      detectRuntimeContext({
        KUBE_NODE_MANAGER_RUNTIME: "  LOCAL ",
        KUBERNETES_SERVICE_HOST: "10.43.0.1",
      }).kind,
    ).toBe("local");
  });

  test("ignora valor inválido e volta a detectar pelo ambiente", () => {
    expect(
      detectRuntimeContext({
        KUBE_NODE_MANAGER_RUNTIME: "docker",
        KUBERNETES_SERVICE_HOST: "10.43.0.1",
      }).kind,
    ).toBe("kubernetes");
  });

  test("reflete a desativação dos schedulers", () => {
    expect(detectRuntimeContext({ KUBE_NODE_MANAGER_DISABLE_SCHEDULERS: "1" }).schedulersEnabled).toBe(false);
    expect(detectRuntimeContext({ KUBE_NODE_MANAGER_DISABLE_SCHEDULERS: "0" }).schedulersEnabled).toBe(true);
    expect(detectRuntimeContext({}).schedulersEnabled).toBe(true);
  });
});
