import type { Inventory } from "./inventory.ts";
import { Readable } from "node:stream";
import type { ManagedNode } from "./node.ts";
import { runRemoteScript, type RemoteRunner } from "./remote.ts";
import { ImageStreamError, streamImageToContainerd } from "./image-stream.ts";
import { managedNameservers } from "./dns-zones.ts";
import { runVerifiedStep, type StepVerification } from "./step.ts";

export type DeployProjectId = "auth" | "net";

export interface DeployStepView {
  stepId: string;
  state: "running" | "completed" | "skipped" | "failed";
  message: string;
}

export interface DeployProgress {
  stepId?: string;
  state?: "running" | "completed" | "skipped" | "failed";
  message: string;
}

export interface DeployResult {
  projectId: DeployProjectId;
  namespace: string;
  hostname: string;
  image: string | null;
  ingressName: string;
  tlsSecretName: string;
  adminSecret: string | null;
  message: string;
}

export class DeployError extends Error {
  code: string;
  recovery: string;
  status: number;

  constructor(code: string, message: string, recovery: string, status = 409) {
    super(message);
    this.name = "DeployError";
    this.code = code;
    this.recovery = recovery;
    this.status = status;
  }
}

export interface ManagerOidcEnv {
  issuer: string;
  clientId: string;
  clientSecret: string;
  publicUrl: string;
  allowedEmails: string[];
  sessionSecret: string;
}

export interface DeployContext {
  projectId: DeployProjectId;
  namespace: string;
  hostname: string;
  /** Repositório GitHub do serviço; obrigatório para publicar. */
  repository: string;
  /** URLs públicas do serviço; a primeira é a principal. */
  urls: string[];
  ingressName: string;
  tlsSecretName: string;
  acmeEmail: string;
  managerImage: string;
  keycloakImage: string;
  postgresImage: string;
  keycloakAdmin: string;
  keycloakAdminPassword: string;
  postgresPassword: string;
  email: string;
  oidc?: ManagerOidcEnv | null;
}

const certManagerVersion = "v1.16.2";
const clusterIssuerName = "letsencrypt-prod";
/** Middleware do Traefik que leva todo acesso HTTP para HTTPS (cookie de login é Secure). */
const httpsRedirectMiddlewareName = "redirect-https";
/**
 * Revisão do manifesto de deploy. Fica anotada no pod template: quando o
 * manifesto ganha sondas/estratégia novas, a verificação deixa de considerar
 * o deployment antigo como "já validado" e aplica a revisão atual (rolling
 * update, sem derrubar a versão que está no ar).
 */
export const deploySpecRevision = "deploy-metadata-v1";
/** Nome do middleware que traduz /ready para a rota nativa do Keycloak. */
const readyRewriteMiddlewareName = "ready-rewrite";
const managerImageDefault = process.env.KUBE_NODE_MANAGER_MANAGER_IMAGE?.trim() || "kube-node-manager:runtime";
const keycloakImageDefault = "quay.io/keycloak/keycloak:26.0.7";
const postgresImageDefault = "postgres:16-alpine";

async function verifyKubernetesReady(
  node: ManagedNode,
  namespace: string,
  deployment: string,
  specRevision: string,
  runRemote: RemoteRunner,
): Promise<StepVerification> {
  const output = await runRemote(node, `set -eu
K() { if [ "$(id -u)" -eq 0 ]; then /usr/local/bin/k3s kubectl "$@"; else sudo -n /usr/local/bin/k3s kubectl "$@"; fi; }
if ! K get namespace '${namespace}' >/dev/null 2>&1; then echo "NAMESPACE_MISSING"; exit 0; fi
if ! K -n '${namespace}' get deployment '${deployment}' >/dev/null 2>&1; then echo "DEPLOYMENT_MISSING"; exit 0; fi
ready="$(K -n '${namespace}' get deployment '${deployment}' -o jsonpath='{.status.readyReplicas}' 2>/dev/null || true)"
desired="$(K -n '${namespace}' get deployment '${deployment}' -o jsonpath='{.spec.replicas}' 2>/dev/null || true)"
updated="$(K -n '${namespace}' get deployment '${deployment}' -o jsonpath='{.status.updatedReplicas}' 2>/dev/null || true)"
available="$(K -n '${namespace}' get deployment '${deployment}' -o jsonpath='{.status.availableReplicas}' 2>/dev/null || true)"
generation="$(K -n '${namespace}' get deployment '${deployment}' -o jsonpath='{.metadata.generation}' 2>/dev/null || true)"
observed="$(K -n '${namespace}' get deployment '${deployment}' -o jsonpath='{.status.observedGeneration}' 2>/dev/null || true)"
spec="$(K -n '${namespace}' get deployment '${deployment}' -o jsonpath='{.spec.template.metadata.annotations.kube-node-manager\\.io/deploy-spec}' 2>/dev/null || true)"
printf 'READY=%s\\nDESIRED=%s\\nUPDATED=%s\\nAVAILABLE=%s\\nGENERATION=%s\\nOBSERVED=%s\\nSPEC=%s\\n' \\
  "\${ready:-0}" "\${desired:-0}" "\${updated:-0}" "\${available:-0}" "\${generation:-0}" "\${observed:-0}" "\${spec:-}"
`, 60_000);
  if (output.includes("NAMESPACE_MISSING")) {
    return { done: false, detail: `namespace ${namespace} ainda não existe` };
  }
  if (output.includes("DEPLOYMENT_MISSING")) {
    return { done: false, detail: `deployment ${deployment} ainda não existe` };
  }
  const number = (label: string): number => Number(output.match(new RegExp(`${label}=(\\d+)`))?.[1] ?? 0);
  const ready = number("READY");
  const desired = number("DESIRED");
  const updated = number("UPDATED");
  const available = number("AVAILABLE");
  const generation = number("GENERATION");
  const observed = number("OBSERVED");
  const spec = output.match(/SPEC=(.*)/)?.[1]?.trim() ?? "";
  const revisionCurrent = spec === specRevision;
  // Só considera pronto quando a revisão nova foi observada e TODOS os pods
  // desejados já são da versão atual: um pod antigo Ready não pode "validar"
  // um deployment que ainda está no meio do rolling update.
  const healthy = desired > 0 &&
    ready >= desired &&
    updated >= desired &&
    available >= desired &&
    observed >= generation;
  const done = healthy && revisionCurrent;
  const detail = done
    ? `${namespace}/${deployment} com ${ready}/${desired} réplicas prontas na revisão ${specRevision}; os pods antigos estão sendo encerrados`
    : [
      `${namespace}/${deployment} com ${ready}/${desired} réplicas prontas`,
      `${updated}/${desired} atualizadas`,
      revisionCurrent ? null : `revisão de deploy ${spec || "antiga"} (o app aplica ${specRevision})`,
      observed >= generation ? null : "aguardando o controlador observar a geração atual",
    ].filter((item): item is string => item !== null).join(", ");
  return { done, detail };
}

/**
 * Rotas de saúde publicadas no Ingress do projeto. O Keycloak expõe as sondas
 * na porta de management (9000) e usa `/health/ready`; o middleware traduz
 * `/ready` para essa rota nativa.
 */
export interface IngressHealthRouting {
  port: number;
  rewriteReady: boolean;
}

async function verifyIngressReady(
  node: ManagedNode,
  context: DeployContext,
  health: IngressHealthRouting | null,
  runRemote: RemoteRunner,
): Promise<StepVerification> {
  const output = await runRemote(node, `set -eu
K() { if [ "$(id -u)" -eq 0 ]; then /usr/local/bin/k3s kubectl "$@"; else sudo -n /usr/local/bin/k3s kubectl "$@"; fi; }
if ! K -n '${context.namespace}' get ingress '${context.ingressName}' >/dev/null 2>&1; then echo "INGRESS_MISSING"; exit 0; fi
host="$(K -n '${context.namespace}' get ingress '${context.ingressName}' -o jsonpath='{.spec.rules[0].host}' 2>/dev/null || true)"
tls="$(K -n '${context.namespace}' get ingress '${context.ingressName}' -o jsonpath='{.spec.tls[0].secretName}' 2>/dev/null || true)"
redirect="$(K -n '${context.namespace}' get ingress '${context.ingressName}' -o jsonpath='{.metadata.annotations.traefik\\.ingress\\.kubernetes\\.io/router\\.middlewares}' 2>/dev/null || true)"
paths="$(K -n '${context.namespace}' get ingress '${context.ingressName}' -o jsonpath='{range .spec.rules[0].http.paths[*]}{.path}{" "}{end}' 2>/dev/null || true)"
printf 'HOST=%s\\nTLS=%s\\nREDIRECT=%s\\nPATHS=%s\\n' "$host" "$tls" "$redirect" "$paths"`, 60_000);
  if (output.includes("INGRESS_MISSING")) {
    return { done: false, detail: `Ingress ${context.ingressName} ainda não existe` };
  }
  const host = output.match(/HOST=(\S+)/)?.[1] ?? "";
  const tls = output.match(/TLS=(\S+)/)?.[1] ?? "";
  const redirect = output.match(/REDIRECT=(.*)/)?.[1]?.trim() ?? "";
  const paths = output.match(/PATHS=(.*)/)?.[1]?.trim().split(/\s+/).filter(Boolean) ?? [];
  const httpsRedirect = redirect.includes(httpsRedirectMiddlewareName);
  const requiredPathList = health ? ["/health", "/ready"] : [];
  const missingPaths = requiredPathList.filter((path) => !paths.includes(path));
  const readyRewrite = !health?.rewriteReady || redirect.includes(readyRewriteMiddlewareName);
  const done = host === context.hostname &&
    tls === context.tlsSecretName &&
    httpsRedirect &&
    missingPaths.length === 0 &&
    readyRewrite;
  return {
    done,
    detail: done
      ? `Ingress ${context.namespace}/${context.ingressName} com host ${host}, TLS ${tls}, redirecionamento HTTPS${requiredPathList.length > 0 ? ` e sondas ${requiredPathList.join(" e ")}` : ""}`
      : [
        `Ingress ${context.namespace}/${context.ingressName} diverge`,
        `host ${host || "ausente"}`,
        `TLS ${tls || "ausente"}`,
        httpsRedirect ? "redirecionando" : "sem redirecionamento HTTPS",
        missingPaths.length > 0 ? `faltam as rotas ${missingPaths.join(" e ")}` : null,
        readyRewrite ? null : `falta o middleware ${readyRewriteMiddlewareName}`,
      ].filter((item): item is string => item !== null).join(", "),
  };
}

async function verifyCertManagerReady(
  node: ManagedNode,
  runRemote: RemoteRunner,
): Promise<StepVerification> {
  const output = await runRemote(node, `set -eu
K() { if [ "$(id -u)" -eq 0 ]; then /usr/local/bin/k3s kubectl "$@"; else sudo -n /usr/local/bin/k3s kubectl "$@"; fi; }
if ! K get deployment -n cert-manager cert-manager-webhook >/dev/null 2>&1; then echo "CERT_MANAGER_MISSING"; exit 0; fi
ready=0
for d in cert-manager cert-manager-webhook cert-manager-cainjector; do
  r="$(K -n cert-manager get deployment "$d" -o jsonpath='{.status.readyReplicas}' 2>/dev/null || true)"
  if [ -n "$r" ] && [ "$r" -ge 1 ]; then ready=$((ready + 1)); fi
done
issuer="$(K get clusterissuer '${clusterIssuerName}' -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null || true)"
printf 'READY=%s\nISSUER=%s\n' "$ready" "$issuer"`, 60_000);
  if (output.includes("CERT_MANAGER_MISSING")) {
    return { done: false, detail: "cert-manager ainda não instalado" };
  }
  const ready = Number(output.match(/READY=(\d+)/)?.[1] ?? 0);
  const issuer = output.match(/ISSUER=(\w+)/)?.[1] ?? "";
  return {
    done: ready >= 3 && issuer === "True",
    detail: ready >= 3 && issuer === "True"
      ? `cert-manager com 3/3 componentes prontos e ClusterIssuer ${clusterIssuerName} pronto`
      : `cert-manager com ${ready}/3 componentes prontos; ClusterIssuer ${clusterIssuerName} ${issuer === "True" ? "pronto" : "ainda não pronto"}`,
  };
}

export function buildDeployContext(
  projectId: DeployProjectId,
  secrets: { adminPassword: string; postgresPassword: string },
  options: {
    acmeEmail?: string;
    managerImage?: string;
    oidc?: ManagerOidcEnv | null;
    repository?: string;
    urls?: string[];
  } = {},
): DeployContext {
  const isAuth = projectId === "auth";
  return {
    projectId,
    namespace: projectId,
    hostname: isAuth ? "auth.hoda5.com" : "net.teintinu.com",
    ingressName: isAuth ? "keycloak" : "manager",
    tlsSecretName: isAuth ? "auth-hoda5-tls" : "net-teintinu-tls",
    acmeEmail: options.acmeEmail ?? "josefernandotolentino@gmail.com",
    managerImage: options.managerImage ?? managerImageDefault,
    keycloakImage: keycloakImageDefault,
    postgresImage: postgresImageDefault,
    keycloakAdmin: "admin",
    keycloakAdminPassword: secrets.adminPassword,
    postgresPassword: secrets.postgresPassword,
    email: options.acmeEmail ?? "josefernandotolentino@gmail.com",
    oidc: options.oidc ?? null,
    repository: options.repository?.trim() ?? "",
    urls: options.urls ?? [],
  };
}

/**
 * Contrato de publicação: todo deploy precisa declarar o repositório GitHub e
 * as URLs públicas (a primeira é a principal). Esses dados viram anotações no
 * pod para a página de infraestrutura agrupar o consumo por repositório.
 */
export function assertDeployMetadata(context: DeployContext): void {
  if (!context.repository.trim() || context.urls.length === 0) {
    throw new DeployError(
      "DEPLOY_METADATA_MISSING",
      `O deploy de ${context.hostname} exige o repositório GitHub e pelo menos uma URL pública.`,
      "Abra o projeto no painel e preencha o repositório e as URLs (separadas por ;). Nada foi alterado no cluster enquanto os dois não estiverem preenchidos.",
      409,
    );
  }
}

/* ------------------------------------------------------------------ */
/* cert-manager e emissor Let's Encrypt (HTTP-01 via Traefik)          */
/* ------------------------------------------------------------------ */

export async function ensureCertManager(
  node: ManagedNode,
  context: DeployContext,
  onProgress: (progress: DeployProgress) => void,
  runRemote: RemoteRunner = runRemoteScript,
): Promise<void> {
  const certManagerReady = () => verifyCertManagerReady(node, runRemote);
  const before = await certManagerReady();
  if (before.done) {
    report(onProgress, "cert-manager", "skipped", `Já estava validado: ${before.detail}.`);
    return;
  }
  report(onProgress, "cert-manager", "running", before.detail);
  const script = `set -eu
K() { if [ "$(id -u)" -eq 0 ]; then /usr/local/bin/k3s kubectl "$@"; else sudo -n /usr/local/bin/k3s kubectl "$@"; fi; }
echo "CERT_MANAGER_INSTALLED"
if ! K get deployment -n cert-manager cert-manager-webhook >/dev/null 2>&1; then
  K apply -f https://github.com/cert-manager/cert-manager/releases/download/${certManagerVersion}/cert-manager.yaml >/dev/null
  echo "CERT_MANAGER_APPLIED"
fi
K -n cert-manager rollout status deployment/cert-manager --timeout=240s >/dev/null 2>&1 || true
K -n cert-manager rollout status deployment/cert-manager-webhook --timeout=240s >/dev/null 2>&1 || true
K -n cert-manager rollout status deployment/cert-manager-cainjector --timeout=240s >/dev/null 2>&1 || true
if ! K get clusterissuer '${clusterIssuerName}' >/dev/null 2>&1; then
  cat <<'YAML' | K apply -f - >/dev/null
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata:
  name: ${clusterIssuerName}
spec:
  acme:
    server: https://acme-v02.api.letsencrypt.org/directory
    email: ${yamlScalar(context.acmeEmail)}
    privateKeySecretRef:
      name: ${clusterIssuerName}-account-key
    solvers:
      - http01:
          ingress:
            ingressClassName: traefik
YAML
  echo "CLUSTER_ISSUER_APPLIED"
fi
K wait --for=condition=Available deployment/cert-manager-webhook -n cert-manager --timeout=240s >/dev/null 2>&1 || true
K get clusterissuer '${clusterIssuerName}' -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null | grep -q True && echo "CLUSTER_ISSUER_READY" || echo "CLUSTER_ISSUER_PENDING"
echo "CERT_MANAGER_DONE"`;
  const output = await runRemote(node, script, 10 * 60_000);
  if (!output.includes("CERT_MANAGER_DONE")) {
    throw new DeployError(
      "CERT_MANAGER_FAILED",
      "A instalação do cert-manager não foi concluída.",
      "Confirme que o nó do control plane tem acesso à internet e repita a implantação. Nenhum projeto foi alterado.",
      502,
    );
  }
  const after = await certManagerReady();
  if (!after.done) {
    failStep(
      onProgress,
      "cert-manager",
      "CERT_MANAGER_NOT_VALIDATED",
      `O cert-manager não confirmou estar pronto: ${after.detail}.`,
      "A etapa não foi marcada como concluída. O app repete automaticamente; se persistir, o cluster pode estar sem acesso à internet para puxar as imagens do cert-manager.",
    );
  }
  report(onProgress, "cert-manager", "completed", `Verificado: ${after.detail}.`);
}

/* ------------------------------------------------------------------ */
/* Namespace + certificado + Ingress                                   */
/* ------------------------------------------------------------------ */

export async function ensureNamespaceAndIngress(
  node: ManagedNode,
  context: DeployContext,
  serviceName: string,
  servicePort: number,
  onProgress: (progress: DeployProgress) => void,
  runRemote: RemoteRunner = runRemoteScript,
  health: IngressHealthRouting | null = null,
): Promise<void> {
  const before = await verifyIngressReady(node, context, health, runRemote);
  if (before.done) {
    report(onProgress, "ingress", "skipped", `Já estava validado: ${before.detail}.`);
    return;
  }
  report(onProgress, "ingress", "running", before.detail);
  const middlewares = [`${context.namespace}-${httpsRedirectMiddlewareName}@kubernetescrd`];
  if (health?.rewriteReady) {
    middlewares.push(`${context.namespace}-${readyRewriteMiddlewareName}@kubernetescrd`);
  }
  const readyRewrite = health?.rewriteReady
    ? `---
apiVersion: traefik.io/v1alpha1
kind: Middleware
metadata:
  name: ${readyRewriteMiddlewareName}
  namespace: ${context.namespace}
spec:
  replacePathRegex:
    regex: ^/ready$
    replacement: /health/ready
`
    : "";
  const healthPaths = health
    ? `          - path: /health
            pathType: Exact
            backend:
              service:
                name: ${serviceName}
                port:
                  number: ${health.port}
          - path: /ready
            pathType: Exact
            backend:
              service:
                name: ${serviceName}
                port:
                  number: ${health.port}
`
    : "";
  const script = `set -eu
K() { if [ "$(id -u)" -eq 0 ]; then /usr/local/bin/k3s kubectl "$@"; else sudo -n /usr/local/bin/k3s kubectl "$@"; fi; }
cat <<'YAML' | K apply -f - >/dev/null
apiVersion: v1
kind: Namespace
metadata:
  name: ${context.namespace}
---
apiVersion: traefik.io/v1alpha1
kind: Middleware
metadata:
  name: ${httpsRedirectMiddlewareName}
  namespace: ${context.namespace}
spec:
  redirectScheme:
    scheme: https
    permanent: true
${readyRewrite}---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: ${context.ingressName}
  namespace: ${context.namespace}
  annotations:
    cert-manager.io/cluster-issuer: ${clusterIssuerName}
    traefik.ingress.kubernetes.io/router.middlewares: ${middlewares.join(",")}
spec:
  ingressClassName: traefik
  tls:
    - hosts: [${yamlScalar(context.hostname)}]
      secretName: ${context.tlsSecretName}
  rules:
    - host: ${yamlScalar(context.hostname)}
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: ${serviceName}
                port:
                  number: ${servicePort}
${healthPaths}YAML
echo "INGRESS_APPLIED"`;
  const output = await runRemote(node, script, 120_000);
  if (!output.includes("INGRESS_APPLIED")) {
    throw new DeployError(
      "INGRESS_FAILED",
      `Não foi possível criar o Ingress de ${context.hostname}.`,
      "Verifique o status do Traefik no cluster e repita a implantação.",
      502,
    );
  }
  const after = await verifyIngressReady(node, context, health, runRemote);
  if (!after.done) {
    failStep(
      onProgress,
      "ingress",
      "INGRESS_NOT_VALIDATED",
      `O Ingress não confirmou o estado esperado: ${after.detail}.`,
      "A etapa não foi marcada como concluída. O app repete automaticamente na próxima verificação.",
    );
  }
  report(onProgress, "ingress", "completed", `Verificado: ${after.detail}.`);
}

/* ------------------------------------------------------------------ */
/* Keycloak + Postgres                                                 */
/* ------------------------------------------------------------------ */

export async function deployKeycloak(
  node: ManagedNode,
  context: DeployContext,
  onProgress: (progress: DeployProgress) => void,
  runRemote: RemoteRunner = runRemoteScript,
): Promise<void> {
  assertDeployMetadata(context);
  await ensureNamespaceAndIngress(node, context, "keycloak", 8080, onProgress, runRemote, {
    port: 9000,
    rewriteReady: true,
  });
  const verifyKeycloak = () => verifyKubernetesReady(node, context.namespace, "keycloak", deploySpecRevision, runRemote);
  const before = await verifyKeycloak();
  if (before.done) {
    report(onProgress, "keycloak", "skipped", `Já estava validado: ${before.detail}.`);
    return;
  }
  report(onProgress, "keycloak", "running", before.detail);
  const script = `set -eu
K() { if [ "$(id -u)" -eq 0 ]; then /usr/local/bin/k3s kubectl "$@"; else sudo -n /usr/local/bin/k3s kubectl "$@"; fi; }
cat <<'YAML' | K apply -f - >/dev/null
apiVersion: v1
kind: Secret
metadata:
  name: keycloak-db
  namespace: ${context.namespace}
type: Opaque
stringData:
  POSTGRES_DB: keycloak
  POSTGRES_USER: keycloak
  POSTGRES_PASSWORD: "${escapeYaml(context.postgresPassword)}"
---
apiVersion: v1
kind: Secret
metadata:
  name: keycloak-admin
  namespace: ${context.namespace}
type: Opaque
stringData:
  KEYCLOAK_ADMIN: "${context.keycloakAdmin}"
  KEYCLOAK_ADMIN_PASSWORD: "${escapeYaml(context.keycloakAdminPassword)}"
---
apiVersion: v1
kind: Service
metadata:
  name: keycloak-db
  namespace: ${context.namespace}
spec:
  selector:
    app: keycloak-db
  ports:
    - port: 5432
      targetPort: 5432
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: keycloak-db
  namespace: ${context.namespace}
spec:
  serviceName: keycloak-db
  replicas: 1
  selector:
    matchLabels:
      app: keycloak-db
  template:
    metadata:
      labels:
        app: keycloak-db
    spec:
      containers:
        - name: postgres
          image: ${context.postgresImage}
          envFrom:
            - secretRef:
                name: keycloak-db
          ports:
            - containerPort: 5432
          readinessProbe:
            exec:
              command: ["sh", "-c", "pg_isready -U keycloak"]
            initialDelaySeconds: 5
            periodSeconds: 5
          volumeMounts:
            - name: data
              mountPath: /var/lib/postgresql/data
              subPath: pgdata
  volumeClaimTemplates:
    - metadata:
        name: data
      spec:
        accessModes: ["ReadWriteOnce"]
        storageClassName: local-path
        resources:
          requests:
            storage: 5Gi
---
apiVersion: v1
kind: Service
metadata:
  name: keycloak
  namespace: ${context.namespace}
spec:
  selector:
    app: keycloak
  ports:
    - name: http
      port: 8080
      targetPort: 8080
    - name: management
      port: 9000
      targetPort: 9000
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: keycloak
  namespace: ${context.namespace}
spec:
  replicas: 1
  revisionHistoryLimit: 3
  progressDeadlineSeconds: 600
  minReadySeconds: 10
  # Zero downtime: o pod novo fica Ready antes de o antigo ser encerrado.
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxUnavailable: 0
      maxSurge: 1
  selector:
    matchLabels:
      app: keycloak
  template:
    metadata:
      labels:
        app: keycloak
      annotations:
        kube-node-manager.io/deploy-spec: "${deploySpecRevision}"
        kube-node-manager.io/repository: ${yamlScalar(context.repository)}
        kube-node-manager.io/urls: ${yamlScalar(context.urls.join(";"))}
    spec:
      terminationGracePeriodSeconds: 60
      containers:
        - name: keycloak
          image: ${context.keycloakImage}
          args: ["start", "--proxy-headers=xforwarded", "--hostname-strict=false"]
          env:
            - name: KC_DB
              value: postgres
            - name: KC_DB_URL
              value: jdbc:postgresql://keycloak-db:5432/keycloak
            - name: KC_DB_USERNAME
              valueFrom:
                secretKeyRef:
                  name: keycloak-db
                  key: POSTGRES_USER
            - name: KC_DB_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: keycloak-db
                  key: POSTGRES_PASSWORD
            - name: KC_HOSTNAME
              value: ${yamlScalar(`https://${context.hostname}`)}
            - name: KC_HTTP_ENABLED
              value: "true"
            - name: KC_HEALTH_ENABLED
              value: "true"
            # Sondas com checagem de banco: /health/ready só responde 200 com o
            # Postgres acessível (a checagem de DB exige métricas habilitadas).
            - name: KC_METRICS_ENABLED
              value: "true"
            - name: KEYCLOAK_ADMIN
              valueFrom:
                secretKeyRef:
                  name: keycloak-admin
                  key: KEYCLOAK_ADMIN
            - name: KEYCLOAK_ADMIN_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: keycloak-admin
                  key: KEYCLOAK_ADMIN_PASSWORD
            - name: JAVA_OPTS_APPEND
              value: "-XX:MaxRAMPercentage=60.0"
          ports:
            - name: http
              containerPort: 8080
            - name: management
              containerPort: 9000
          startupProbe:
            httpGet:
              path: /health/started
              port: 9000
            periodSeconds: 10
            failureThreshold: 60
          livenessProbe:
            httpGet:
              path: /health/live
              port: 9000
            periodSeconds: 10
            failureThreshold: 3
          readinessProbe:
            httpGet:
              path: /health/ready
              port: 9000
            periodSeconds: 5
            failureThreshold: 3
          lifecycle:
            preStop:
              exec:
                command: ["sh", "-c", "sleep 10"]
          resources:
            requests:
              memory: 1Gi
              cpu: 250m
            limits:
              memory: 2Gi
YAML
K -n ${context.namespace} rollout status deployment/keycloak --timeout=420s >/dev/null 2>&1 || true
state="$(K -n ${context.namespace} get deployment keycloak -o jsonpath='{.status.readyReplicas}' 2>/dev/null || true)"
printf 'KEYCLOAK_READY=%s\\n' "\${state:-0}"
echo "KEYCLOAK_APPLIED"`;
  const output = await runRemote(node, script, 12 * 60_000);
  if (!output.includes("KEYCLOAK_APPLIED")) {
    throw new DeployError(
      "KEYCLOAK_FAILED",
      "O Keycloak não foi aplicado no cluster.",
      "Verifique os eventos do namespace auth com `kubectl -n auth get events`. Nenhum dado existente foi alterado.",
      502,
    );
  }
  const after = await verifyKeycloak();
  if (!after.done) {
    failStep(
      onProgress,
      "keycloak",
      "KEYCLOAK_NOT_VALIDATED",
      `O Keycloak não ficou pronto: ${after.detail}.`,
      "A etapa não foi marcada como concluída. O app verifica novamente e repete automaticamente; acompanhe o namespace auth no cluster.",
    );
  }
  report(onProgress, "keycloak", "completed", `Verificado: ${after.detail}.`);
}

/* ------------------------------------------------------------------ */
/* Gerenciador (net) com imagem local                                  */
/* ------------------------------------------------------------------ */

export async function deployManager(
  node: ManagedNode,
  context: DeployContext,
  onProgress: (progress: DeployProgress) => void,
  runRemote: RemoteRunner = runRemoteScript,
): Promise<void> {
  assertDeployMetadata(context);
  report(onProgress, "manager-image", "running", "Verificando a imagem local do gerenciador no nó.");
  const imageCheck = await runRemote(node, `set -eu
K() { if [ "$(id -u)" -eq 0 ]; then /usr/local/bin/k3s kubectl "$@"; else sudo -n /usr/local/bin/k3s kubectl "$@"; fi; }
if /usr/local/bin/k3s ctr images ls -q 2>/dev/null | grep -q '${trimImageReference(context.managerImage)}'; then
  echo "IMAGE_PRESENT"
else
  echo "IMAGE_MISSING"
fi
oidc="$(K -n ${context.namespace} get deployment manager -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="KUBE_NODE_MANAGER_OIDC_CLIENT_ID")].value}' 2>/dev/null || true)"
printf 'OIDC_CLIENT=%s\\n' "\${oidc:-none}"
`, 60_000);
  if (!imageCheck.includes("IMAGE_PRESENT")) {
    throw new DeployError(
      "MANAGER_IMAGE_MISSING",
      `A imagem ${context.managerImage} não está no nó do control plane.`,
      "Abra Preparar projeto net no app local: ele constrói a imagem com o código atual e importa direto no containerd do K3s. Depois a publicação continua sozinha.",
      409,
    );
  }
  report(onProgress, "manager-image", "completed", `Imagem ${context.managerImage} presente no containerd.`);
  await ensureNamespaceAndIngress(node, context, "manager", 17777, onProgress, runRemote);
  const verifyManager = () => verifyKubernetesReady(node, context.namespace, "manager", deploySpecRevision, runRemote);
  const before = await verifyManager();
  const oidcApplied = Boolean(
    context.oidc && imageCheck.includes(`OIDC_CLIENT=${context.oidc.clientId}`),
  );
  if (before.done && (!context.oidc || oidcApplied)) {
    report(onProgress, "manager", "skipped", `Já estava validado: ${before.detail}.`);
    return;
  }
  report(onProgress, "manager", "running", before.detail);
  const oidcSecret = context.oidc
    ? `apiVersion: v1
kind: Secret
metadata:
  name: manager-oidc
  namespace: ${context.namespace}
type: Opaque
stringData:
  clientSecret: ${yamlScalar(context.oidc.clientSecret)}
  sessionSecret: ${yamlScalar(context.oidc.sessionSecret)}
---
`
    : "";
  const oidcEnv = context.oidc
    ? `            - name: KUBE_NODE_MANAGER_OIDC_ISSUER
              value: ${yamlScalar(context.oidc.issuer)}
            - name: KUBE_NODE_MANAGER_OIDC_CLIENT_ID
              value: ${yamlScalar(context.oidc.clientId)}
            - name: KUBE_NODE_MANAGER_OIDC_PUBLIC_URL
              value: ${yamlScalar(context.oidc.publicUrl)}
            - name: KUBE_NODE_MANAGER_OIDC_ALLOWED_EMAILS
              value: ${yamlScalar(context.oidc.allowedEmails.join(","))}
            - name: KUBE_NODE_MANAGER_OIDC_CLIENT_SECRET
              valueFrom:
                secretKeyRef:
                  name: manager-oidc
                  key: clientSecret
            - name: KUBE_NODE_MANAGER_OIDC_SESSION_SECRET
              valueFrom:
                secretKeyRef:
                  name: manager-oidc
                  key: sessionSecret
`
    : "";
  const script = `set -eu
K() { if [ "$(id -u)" -eq 0 ]; then /usr/local/bin/k3s kubectl "$@"; else sudo -n /usr/local/bin/k3s kubectl "$@"; fi; }
cat <<'YAML' | K apply -f - >/dev/null
${oidcSecret}apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: manager-data
  namespace: ${context.namespace}
spec:
  accessModes: ["ReadWriteOnce"]
  storageClassName: local-path
  resources:
    requests:
      storage: 2Gi
---
apiVersion: v1
kind: Service
metadata:
  name: manager
  namespace: ${context.namespace}
spec:
  selector:
    app: manager
  ports:
    - port: 17777
      targetPort: 17777
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: manager
  namespace: ${context.namespace}
spec:
  replicas: 1
  revisionHistoryLimit: 3
  progressDeadlineSeconds: 600
  minReadySeconds: 5
  # Zero downtime: o pod novo só substitui o antigo depois de /ready responder
  # 200. Os dois compartilham o PVC por poucos segundos (SQLite com timeout).
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxUnavailable: 0
      maxSurge: 1
  selector:
    matchLabels:
      app: manager
  template:
    metadata:
      labels:
        app: manager
      annotations:
        kube-node-manager.io/deploy-spec: "${deploySpecRevision}"
        kube-node-manager.io/repository: ${yamlScalar(context.repository)}
        kube-node-manager.io/urls: ${yamlScalar(context.urls.join(";"))}
    spec:
      terminationGracePeriodSeconds: 30
      containers:
        - name: app
          image: ${context.managerImage}
          imagePullPolicy: IfNotPresent
          env:
            - name: HOST
              value: "0.0.0.0"
            - name: PORT
              value: "17777"
            - name: XDG_STATE_HOME
              value: /data
            - name: KUBE_NODE_MANAGER_KNOWN_HOSTS
              value: /data/ssh/known_hosts
            - name: KUBE_NODE_MANAGER_ALLOWED_HOSTS
              value: "${context.hostname}"
            - name: KUBE_NODE_MANAGER_RUNTIME
              value: "kubernetes"
            # Nada roda sozinho: o app publicado só converte quando o usuário
            # clica em "Preparar projeto" (a API dispara a verificação).
            - name: KUBE_NODE_MANAGER_DISABLE_SCHEDULERS
              value: "1"
${oidcEnv}          ports:
            - containerPort: 17777
          startupProbe:
            httpGet:
              path: /health
              port: 17777
            periodSeconds: 5
            failureThreshold: 30
          livenessProbe:
            httpGet:
              path: /health
              port: 17777
            periodSeconds: 10
            failureThreshold: 3
          readinessProbe:
            httpGet:
              path: /ready
              port: 17777
            periodSeconds: 5
            failureThreshold: 2
            successThreshold: 1
          lifecycle:
            preStop:
              exec:
                command: ["sh", "-c", "sleep 5"]
          volumeMounts:
            - name: data
              mountPath: /data
      volumes:
        - name: data
          persistentVolumeClaim:
            claimName: manager-data
YAML
K -n ${context.namespace} rollout status deployment/manager --timeout=300s >/dev/null 2>&1 || true
ready="$(K -n ${context.namespace} get deployment manager -o jsonpath='{.status.readyReplicas}' 2>/dev/null || true)"
printf 'MANAGER_READY=%s\\n' "\${ready:-0}"
echo "MANAGER_APPLIED"`;
  const output = await runRemote(node, script, 8 * 60_000);
  if (!output.includes("MANAGER_APPLIED")) {
    throw new DeployError(
      "MANAGER_FAILED",
      "O gerenciador não foi aplicado no cluster.",
      "Confira os eventos do namespace net. Nenhum dado local foi alterado.",
      502,
    );
  }
  const after = await verifyManager();
  if (!after.done) {
    failStep(
      onProgress,
      "manager",
      "MANAGER_NOT_VALIDATED",
      `O gerenciador não ficou pronto: ${after.detail}.`,
      "A etapa não foi marcada como concluída. O app verifica novamente e repete automaticamente; confira o namespace net no cluster.",
    );
  }
  report(onProgress, "manager", "completed", `Verificado: ${after.detail}.`);
}

/* ------------------------------------------------------------------ */
/* Verificação final (certificado + resposta HTTPS)                    */
/* ------------------------------------------------------------------ */

export interface DeploymentVerification {
  certificateReady: boolean;
  httpsStatus: string | null;
  ingressAddress: string | null;
  /** Status de /health (liveness) e /ready (readiness) no hostname público. */
  healthStatus: string | null;
  readyStatus: string | null;
}

export async function verifyProjectDeployment(
  node: ManagedNode,
  context: DeployContext,
  onProgress: (progress: DeployProgress) => void,
  runRemote: RemoteRunner = runRemoteScript,
): Promise<DeploymentVerification> {
  report(onProgress, "verify", "running", `Aguardando o certificado de ${context.hostname} e testando HTTPS.`);
  const script = `set -eu
K() { if [ "$(id -u)" -eq 0 ]; then /usr/local/bin/k3s kubectl "$@"; else sudo -n /usr/local/bin/k3s kubectl "$@"; fi; }
attempts=0
cert="no"
while [ "$attempts" -lt 30 ]; do
  state="$(K -n ${context.namespace} get certificate '${context.tlsSecretName}' -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null || true)"
  if [ "$state" = "True" ]; then cert="yes"; break; fi
  sleep 10
  attempts=$((attempts + 1))
done
printf 'CERT_READY=%s\\n' "$cert"
address="$(K -n ${context.namespace} get ingress '${context.ingressName}' -o jsonpath='{.status.loadBalancer.ingress[0].ip}' 2>/dev/null || true)"
printf 'INGRESS_ADDRESS=%s\\n' "\${address:-none}"
status="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 -k "https://${context.hostname}/" 2>/dev/null || echo 000)"
health="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 -k "https://${context.hostname}/health" 2>/dev/null || echo 000)"
ready="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 -k "https://${context.hostname}/ready" 2>/dev/null || echo 000)"
printf 'HTTPS_STATUS=%s\\nHEALTH_STATUS=%s\\nREADY_STATUS=%s\\n' "$status" "$health" "$ready"
echo "VERIFY_DONE"`;
  const output = await runRemote(node, script, 6 * 60_000);
  const certificateReady = output.includes("CERT_READY=yes");
  const httpsStatus = output.match(/HTTPS_STATUS=(\d{3})/)?.[1] ?? null;
  const ingressAddress = output.match(/INGRESS_ADDRESS=(\S+)/)?.[1] ?? null;
  const healthStatus = output.match(/HEALTH_STATUS=(\d{3})/)?.[1] ?? null;
  const readyStatus = output.match(/READY_STATUS=(\d{3})/)?.[1] ?? null;
  const probesReady = healthStatus === "200" && readyStatus === "200";
  report(
    onProgress,
    "verify",
    "completed",
    certificateReady && probesReady
      ? `Certificado emitido para ${context.hostname}; /health e /ready responderam 200 e HTTPS respondeu ${httpsStatus ?? "?"}.`
      : certificateReady
        ? `Certificado emitido para ${context.hostname}, mas as sondas ainda não confirmaram 200 (/health ${healthStatus ?? "?"}, /ready ${readyStatus ?? "?"}); o app continua verificando.`
        : `Certificado de ${context.hostname} ainda pendente${httpsStatus && httpsStatus !== "000" ? ` (HTTPS ${httpsStatus})` : ""}. O cert-manager continua tentando; confira a delegação DNS do domínio.`,
  );
  return {
    certificateReady,
    httpsStatus,
    ingressAddress: ingressAddress === "none" ? null : ingressAddress,
    healthStatus,
    readyStatus,
  };
}

export function deploymentNameserverHint(): string {
  return `O certificado é emitido com desafio HTTP-01 pelo Traefik, então o domínio precisa resolver para ${managedNameservers.join(" ou ")} ou para o endereço do Ingress.`;
}

function trimImageReference(image: string): string {
  return image.replace(/^docker\.io\//, "");
}

function failStep(
  onProgress: (progress: DeployProgress) => void,
  stepId: string,
  code: string,
  message: string,
  recovery: string,
): never {
  onProgress({ stepId, state: "failed", message });
  throw new DeployError(code, message, recovery, 502);
}

function yamlScalar(value: string): string {
  return `"${escapeYaml(value)}"`;
}

function escapeYaml(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function report(
  onProgress: (progress: DeployProgress) => void,
  stepId: string,
  state: Exclude<NonNullable<DeployProgress["state"]>, "failed">,
  message: string,
): void {
  onProgress({ stepId, state, message });
}

export type ImageStream = (node: ManagedNode, image: string, tar: Uint8Array) => Promise<string>;

export interface ImportImageResult {
  image: string;
  imported: boolean;
  detail: string;
}

/** Importa uma imagem (tar do docker save) direto no containerd do K3s do control plane. */
export async function importContainerImage(
  node: ManagedNode,
  image: string,
  tarStream: Uint8Array,
  options: { stream?: ImageStream; runRemote?: RemoteRunner } = {},
): Promise<ImportImageResult> {
  if (tarStream.byteLength === 0) {
    throw new DeployError("IMAGE_EMPTY", "O arquivo da imagem está vazio.", "Gere o tar com `docker save` e envie novamente.", 400);
  }
  if (!/^[a-z0-9][a-z0-9._/-]*(:[a-zA-Z0-9._-]+)?$/.test(image)) {
    throw new DeployError("IMAGE_REFERENCE_INVALID", `A referência de imagem '${image}' é inválida.`, "Use o formato nome:tag, por exemplo kube-node-manager:runtime.", 400);
  }
  const stream = options.stream ?? streamImageOverSsh;
  const runRemote = options.runRemote ?? runRemoteScript;
  await stream(node, image, tarStream);
  const output = await runRemote(node, `set -eu
if /usr/local/bin/k3s ctr images ls -q 2>/dev/null | grep -q '${image}'; then echo "IMAGE_IMPORTED"; else echo "IMAGE_NOT_FOUND"; fi`, 60_000);
  if (!output.includes("IMAGE_IMPORTED")) {
    throw new DeployError(
      "IMAGE_IMPORT_FAILED",
      `A imagem não apareceu no containerd como ${image}.`,
      "Confirme a tag usada no `docker save` e envie novamente.",
      502,
    );
  }
  return { image, imported: true, detail: "Imagem importada no containerd do K3s." };
}

function streamImageOverSsh(node: ManagedNode, _image: string, tar: Uint8Array): Promise<string> {
  return streamImageToContainerd(node, Readable.from([Buffer.from(tar)])).catch((error: unknown) => {
    if (error instanceof ImageStreamError) {
      throw new DeployError(error.code, error.message, error.recovery, error.status);
    }
    throw error;
  });
}

export function projectDeployEnabled(projectId: DeployProjectId): boolean {
  return projectId === "auth" || projectId === "net";
}

export function missingManagerImageHint(context: DeployContext): string {
  return `A imagem ${context.managerImage} precisa estar no containerd do nó antes de implantar o gerenciador.`;
}
