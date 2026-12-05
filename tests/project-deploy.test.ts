import { describe, expect, test } from "bun:test";
import {
  DeployError,
  buildDeployContext,
  deployKeycloak,
  deployManager,
  ensureCertManager,
  importContainerImage,
  deploySpecRevision,
  verifyProjectDeployment,
  type DeployProgress,
} from "../src/project-deploy.ts";
import type { ManagedNode } from "../src/node.ts";

const controlPlane: ManagedNode = {
  host: "cp.example.com",
  user: "root",
  port: 22,
  role: "control-plane",
  dnsRole: "ns2",
  createdAt: "",
  updatedAt: "",
};

const deployMetadata = {
  repository: "https://github.com/teintinu/auth",
  urls: ["https://auth.hoda5.com"],
};

const context = buildDeployContext("auth", {
  adminPassword: "admin-senha-forte",
  postgresPassword: "db-senha-forte",
}, { acmeEmail: "dono@example.com", ...deployMetadata });

function runner(responder: (script: string) => string, scripts: string[] = []) {
  return async (_node: ManagedNode, script: string) => {
    scripts.push(script);
    return responder(script);
  };
}

describe("deploy context", () => {
  test("derives namespace, hostname and TLS names for each project", () => {
    expect(context).toMatchObject({
      projectId: "auth",
      namespace: "auth",
      hostname: "auth.hoda5.com",
      ingressName: "keycloak",
      tlsSecretName: "auth-hoda5-tls",
    });
    const net = buildDeployContext("net", { adminPassword: "a", postgresPassword: "b" }, {
      repository: "https://github.com/teintinu/net",
      urls: ["https://net.teintinu.com", "https://www.net.teintinu.com"],
    });
    expect(net).toMatchObject({
      namespace: "net",
      hostname: "net.teintinu.com",
      ingressName: "manager",
      managerImage: "kube-node-manager:runtime",
      repository: "https://github.com/teintinu/net",
      urls: ["https://net.teintinu.com", "https://www.net.teintinu.com"],
    });
  });
});

function deployAwareRunner(
  deployContext: ReturnType<typeof buildDeployContext>,
  options: {
    certManager?: "install" | "ready" | "never";
    ingress?: "apply" | "ready";
    workload?: "apply" | "ready" | "never";
  } = {},
  scripts: string[] = [],
) {
  let certChecks = 0;
  let ingressChecks = 0;
  let workloadChecks = 0;
  const middlewares = `${deployContext.namespace}-redirect-https@kubernetescrd,${deployContext.namespace}-ready-rewrite@kubernetescrd`;
  const ingressOutput = `HOST=${deployContext.hostname}\nTLS=${deployContext.tlsSecretName}\nREDIRECT=${middlewares}\nPATHS=/ /health /ready`;
  const workloadOutput = `READY=1\nDESIRED=1\nUPDATED=1\nAVAILABLE=1\nGENERATION=1\nOBSERVED=1\nSPEC=${deploySpecRevision}`;
  const workloadPending = `READY=0\nDESIRED=1\nUPDATED=0\nAVAILABLE=0\nGENERATION=1\nOBSERVED=1\nSPEC=${deploySpecRevision}`;
  return async (_node: ManagedNode, script: string) => {
    scripts.push(script);
    if (script.includes("CERT_MANAGER_MISSING")) {
      if (options.certManager === "ready") return "READY=3\nISSUER=True";
      if (options.certManager === "never") return "CERT_MANAGER_MISSING";
      certChecks += 1;
      return certChecks === 1 ? "CERT_MANAGER_MISSING" : "READY=3\nISSUER=True";
    }
    if (script.includes("INGRESS_MISSING")) {
      if (options.ingress === "ready") return ingressOutput;
      ingressChecks += 1;
      return ingressChecks === 1 ? "INGRESS_MISSING" : ingressOutput;
    }
    if (script.includes("NAMESPACE_MISSING")) {
      if (options.workload === "ready") return workloadOutput;
      if (options.workload === "never") return workloadPending;
      workloadChecks += 1;
      return workloadChecks === 1 ? "NAMESPACE_MISSING" : workloadOutput;
    }
    if (script.includes("CERT_MANAGER_APPLIED") || script.includes("CERT_MANAGER_DONE")) {
      return "CERT_MANAGER_APPLIED\nCLUSTER_ISSUER_APPLIED\nCLUSTER_ISSUER_READY\nCERT_MANAGER_DONE";
    }
    if (script.includes("INGRESS_APPLIED")) return "INGRESS_APPLIED";
    if (script.includes("KEYCLOAK_APPLIED")) return "KEYCLOAK_READY=1\nKEYCLOAK_APPLIED";
    if (script.includes("MANAGER_APPLIED")) return "MANAGER_READY=1\nMANAGER_APPLIED";
    if (script.includes("IMAGE_PRESENT")) return "IMAGE_PRESENT";
    return "";
  };
}

describe("cert-manager", () => {
  test("applies cert-manager and the Let's Encrypt ClusterIssuer, then reports readiness", async () => {
    const scripts: string[] = [];
    const progress: DeployProgress[] = [];
    await ensureCertManager(
      controlPlane,
      context,
      (update) => progress.push(update),
      deployAwareRunner(context, {}, scripts),
    );

    const script = scripts.find((entry) => entry.includes("cert-manager.yaml"))!;
    expect(script).toContain("cert-manager.yaml");
    expect(script).toContain("kind: ClusterIssuer");
    expect(script).toContain("https://acme-v02.api.letsencrypt.org/directory");
    expect(script).toContain("dono@example.com");
    expect(script).toContain("http01");
    expect(script).toContain("ingressClassName: traefik");
    expect(progress.at(-1)?.message).toContain("pronto");
  });

  test("fails with an actionable error when the cluster cannot be reached", async () => {
    await expect(ensureCertManager(controlPlane, context, () => {}, async () => "sem resposta"))
      .rejects.toThrow(DeployError);
  });
});

describe("keycloak", () => {
  test("applies namespace, ingress, secrets, postgres and keycloak", async () => {
    const scripts: string[] = [];
    const progress: DeployProgress[] = [];
    await deployKeycloak(
      controlPlane,
      context,
      (update) => progress.push(update),
      deployAwareRunner(context, {}, scripts),
    );

    const ingressScript = scripts.find((script) => script.includes("kind: Ingress"))!;
    expect(ingressScript).toContain("kind: Ingress");
    expect(ingressScript).toContain("cert-manager.io/cluster-issuer");
    expect(ingressScript).toContain("auth.hoda5.com");
    expect(ingressScript).toContain("kind: Middleware");
    expect(ingressScript).toContain("redirectScheme");
    expect(ingressScript).toContain("traefik.ingress.kubernetes.io/router.middlewares");
    expect(ingressScript).toContain("auth-redirect-https@kubernetescrd");
    expect(ingressScript).toContain("auth-hoda5-tls");

    const workloadScript = scripts.find((script) => script.includes("kind: StatefulSet"))!;
    expect(workloadScript).toContain("kind: StatefulSet");
    expect(workloadScript).toContain("postgres:16-alpine");
    expect(workloadScript).toContain("quay.io/keycloak/keycloak:26.0.7");
    expect(workloadScript).toContain("admin-senha-forte");
    expect(workloadScript).toContain("KC_DB");
    expect(workloadScript).toContain("volumeClaimTemplates");
    expect(workloadScript).not.toContain("type: Recreate");
    expect(workloadScript).toContain("type: RollingUpdate");
    expect(workloadScript).toContain("maxUnavailable: 0");
    expect(workloadScript).toContain("maxSurge: 1");
    expect(workloadScript).toContain("path: /health/ready");
    expect(workloadScript).toContain("path: /health/live");
    expect(workloadScript).toContain("containerPort: 9000");
    expect(ingressScript).toContain("path: /health");
    expect(ingressScript).toContain("path: /ready");
    expect(ingressScript).toContain("replacePathRegex");
    expect(ingressScript).toContain("replacement: /health/ready");
    expect(progress.at(-1)?.message).toContain("Verificado");
    expect(progress.at(-1)?.state).toBe("completed");
  });
});

describe("manager deployment", () => {
  test("refuses to deploy without the local image", async () => {
    await expect(deployManager(
      controlPlane,
      buildDeployContext("net", { adminPassword: "a", postgresPassword: "b" }, deployMetadata),
      () => {},
      runner(() => "IMAGE_MISSING"),
    )).rejects.toThrow("não está no nó");
  });

  test("applies the manager deployment with a PVC when the image exists", async () => {
    const scripts: string[] = [];
    const progress: DeployProgress[] = [];
    const net = buildDeployContext("net", { adminPassword: "a", postgresPassword: "b" }, deployMetadata);
    await deployManager(
      controlPlane,
      net,
      (update) => progress.push(update),
      deployAwareRunner(net, {}, scripts),
    );

    const deployScript = scripts.find((script) => script.includes("kind: Deployment"))!;
    expect(deployScript).toContain("kube-node-manager:runtime");
    expect(deployScript).toContain("PersistentVolumeClaim");
    expect(deployScript).toContain("XDG_STATE_HOME");
    expect(deployScript).toContain("KUBE_NODE_MANAGER_RUNTIME");
    expect(deployScript).toContain("KUBE_NODE_MANAGER_DISABLE_SCHEDULERS");
    expect(deployScript).toContain("Nada roda sozinho");
    expect(deployScript).not.toContain("type: Recreate");
    expect(deployScript).toContain("type: RollingUpdate");
    expect(deployScript).toContain("maxUnavailable: 0");
    expect(deployScript).toContain("maxSurge: 1");
    expect(deployScript).toContain("path: /health");
    expect(deployScript).toContain("path: /ready");
    expect(deployScript).toContain("preStop");
    expect(deployScript).toContain("deploy-spec");
    const ingressScript = scripts.find((script) => script.includes("kind: Ingress"))!;
    expect(ingressScript).toContain("net.teintinu.com");
    expect(ingressScript).toContain("net-teintinu-tls");
    expect(progress.some((step) => step.message.includes("Imagem"))).toBe(true);
    expect(progress.at(-1)?.state).toBe("completed");
  });
});

describe("contrato dos passos (verificar → executar → verificar → marcar)", () => {
  test("não reaplica a etapa quando a verificação diz que já está pronta", async () => {
    const scripts: string[] = [];
    const progress: DeployProgress[] = [];
    await deployKeycloak(
      controlPlane,
      context,
      (update) => progress.push(update),
      deployAwareRunner(context, { certManager: "ready", ingress: "ready", workload: "ready" }, scripts),
    );

    expect(scripts.some((script) => script.includes("kind: StatefulSet"))).toBe(false);
    expect(scripts.some((script) => script.includes("kind: Ingress"))).toBe(false);
    expect(progress.every((update) => update.state === "skipped" || update.state === "completed")).toBe(true);
  });

  test("não considera validado enquanto o pod novo ainda não está no ar", async () => {
    const net = buildDeployContext("net", { adminPassword: "a", postgresPassword: "b" }, deployMetadata);
    const scripts: string[] = [];
    const runner = async (_node: ManagedNode, script: string) => {
      scripts.push(script);
      if (script.includes("IMAGE_PRESENT")) return "IMAGE_PRESENT\nOIDC_CLIENT=none";
      if (script.includes("INGRESS_MISSING")) {
        return `HOST=net.teintinu.com\nTLS=net-teintinu-tls\nREDIRECT=net-redirect-https@kubernetescrd\nPATHS=/`;
      }
      // Pod antigo Ready, mas nenhum pod da versão nova: rollout incompleto.
      if (script.includes("NAMESPACE_MISSING")) {
        return `READY=1\nDESIRED=1\nUPDATED=0\nAVAILABLE=1\nGENERATION=2\nOBSERVED=2\nSPEC=${deploySpecRevision}`;
      }
      if (script.includes("MANAGER_APPLIED")) return "MANAGER_READY=1\nMANAGER_APPLIED";
      return "";
    };

    await expect(deployManager(controlPlane, net, () => {}, runner))
      .rejects.toMatchObject({ code: "MANAGER_NOT_VALIDATED" });
    // A etapa não foi pulada: o manifesto foi aplicado para iniciar o rolling update.
    expect(scripts.some((script) => script.includes("MANAGER_APPLIED"))).toBe(true);
  });

  test("reaplica quando o deployment está com a revisão antiga do manifesto", async () => {
    const net = buildDeployContext("net", { adminPassword: "a", postgresPassword: "b" }, deployMetadata);
    let applied = false;
    const runner = async (_node: ManagedNode, script: string) => {
      if (script.includes("IMAGE_PRESENT")) return "IMAGE_PRESENT\nOIDC_CLIENT=none";
      if (script.includes("INGRESS_MISSING")) {
        return `HOST=net.teintinu.com\nTLS=net-teintinu-tls\nREDIRECT=net-redirect-https@kubernetescrd\nPATHS=/`;
      }
      if (script.includes("NAMESPACE_MISSING")) {
        return `READY=1\nDESIRED=1\nUPDATED=1\nAVAILABLE=1\nGENERATION=1\nOBSERVED=1\nSPEC=${applied ? deploySpecRevision : "revisao-antiga"}`;
      }
      if (script.includes("MANAGER_APPLIED")) {
        applied = true;
        return "MANAGER_READY=1\nMANAGER_APPLIED";
      }
      return "";
    };

    await deployManager(controlPlane, net, () => {}, runner);
    expect(applied).toBe(true);
  });

  test("não marca como concluído quando a verificação final falha", async () => {
    const progress: DeployProgress[] = [];
    await expect(deployManager(
      controlPlane,
      buildDeployContext("net", { adminPassword: "a", postgresPassword: "b" }, deployMetadata),
      (update) => progress.push(update),
      deployAwareRunner(
        buildDeployContext("net", { adminPassword: "a", postgresPassword: "b" }, deployMetadata),
        { workload: "never" },
      ),
    )).rejects.toMatchObject({ code: "MANAGER_NOT_VALIDATED" });
    expect(progress.some((update) => update.stepId === "manager" && update.state === "failed")).toBe(true);
    expect(progress.some((update) => update.stepId === "manager" && update.state === "completed")).toBe(false);
  });
});

describe("verification", () => {
  test("reports certificate readiness and HTTPS status", async () => {
    const result = await verifyProjectDeployment(
      controlPlane,
      context,
      () => {},
      runner(() => "CERT_READY=yes\nINGRESS_ADDRESS=187.124.248.88\nHTTPS_STATUS=502\nHEALTH_STATUS=200\nREADY_STATUS=200\nVERIFY_DONE"),
    );
    expect(result).toEqual({
      certificateReady: true,
      httpsStatus: "502",
      ingressAddress: "187.124.248.88",
      healthStatus: "200",
      readyStatus: "200",
    });
  });

  test("keeps the deployment pending when the certificate is not ready", async () => {
    const progress: DeployProgress[] = [];
    const result = await verifyProjectDeployment(
      controlPlane,
      context,
      (update) => progress.push(update),
      runner(() => "CERT_READY=no\nINGRESS_ADDRESS=none\nHTTPS_STATUS=000\nHEALTH_STATUS=503\nREADY_STATUS=503\nVERIFY_DONE"),
    );
    expect(result.certificateReady).toBe(false);
    expect(progress.at(-1)?.message).toContain("pendente");
  });
});

describe("image import", () => {
  test("streams the tar over ssh and confirms the tag in containerd", async () => {
    const streamed: Uint8Array[] = [];
    const result = await importContainerImage(
      controlPlane,
      "kube-node-manager:local",
      new Uint8Array([1, 2, 3, 4]),
      {
        stream: async (_node, _image, tar) => {
          streamed.push(tar);
          return "";
        },
        runRemote: async () => "IMAGE_IMPORTED",
      },
    );

    expect(result.imported).toBe(true);
    expect(streamed[0]).toEqual(new Uint8Array([1, 2, 3, 4]));
  });

  test("validates the image reference and the empty file", async () => {
    await expect(importContainerImage(controlPlane, "Imagem Invalida!", new Uint8Array([1]), {
      stream: async () => "",
      runRemote: async () => "IMAGE_IMPORTED",
    })).rejects.toThrow("inválida");

    await expect(importContainerImage(controlPlane, "ok:tag", new Uint8Array([]), {
      stream: async () => "",
      runRemote: async () => "IMAGE_IMPORTED",
    })).rejects.toThrow("vazio");
  });

  test("fails when the tag never appears in containerd", async () => {
    await expect(importContainerImage(controlPlane, "ok:tag", new Uint8Array([1]), {
      stream: async () => "",
      runRemote: async () => "IMAGE_NOT_FOUND",
    })).rejects.toThrow("não apareceu");
  });
});

describe("metadados obrigatórios do deploy", () => {
  test("recusa publicar sem repositório e sem URL principal, sem tocar no cluster", async () => {
    const scripts: string[] = [];
    const run = runner(() => "nada", scripts);
    const withoutMetadata = buildDeployContext("net", { adminPassword: "a", postgresPassword: "b" });

    const manager = deployManager(controlPlane, withoutMetadata, () => {}, run);
    await expect(manager).rejects.toBeInstanceOf(DeployError);
    await expect(manager).rejects.toMatchObject({
      code: "DEPLOY_METADATA_MISSING",
      recovery: expect.stringContaining("separadas por ;"),
    });

    const keycloak = deployKeycloak(controlPlane, withoutMetadata, () => {}, run);
    await expect(keycloak).rejects.toMatchObject({ code: "DEPLOY_METADATA_MISSING" });
    expect(scripts).toHaveLength(0);

    const withoutUrl = buildDeployContext("net", { adminPassword: "a", postgresPassword: "b" }, {
      repository: "https://github.com/teintinu/net",
      urls: [],
    });
    await expect(deployManager(controlPlane, withoutUrl, () => {}, run))
      .rejects.toMatchObject({ code: "DEPLOY_METADATA_MISSING" });
    expect(scripts).toHaveLength(0);
  });

  test("uma URL principal basta; as extras são opcionais", async () => {
    const withOneUrl = buildDeployContext("net", { adminPassword: "a", postgresPassword: "b" }, {
      repository: "https://github.com/teintinu/net",
      urls: ["https://net.teintinu.com"],
    });
    const scripts: string[] = [];
    await deployManager(controlPlane, withOneUrl, () => {}, deployAwareRunner(withOneUrl, {}, scripts));

    const deployScript = scripts.find((script) => script.includes("kind: Deployment"))!;
    expect(deployScript).toContain('kube-node-manager.io/urls: "https://net.teintinu.com"');
    expect(deployScript).toContain('kube-node-manager.io/repository: "https://github.com/teintinu/net"');
  });
});
