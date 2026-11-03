export type RuntimeKind = "local" | "kubernetes";

export interface RuntimeContext {
  /** Onde este processo executa: console local ou pod no cluster. */
  kind: RuntimeKind;
  /** Schedulers automáticos estão ativos neste processo. */
  schedulersEnabled: boolean;
  /** Rótulo curto do cabeçalho. */
  label: string;
  /** Texto do indicador de conexão do cabeçalho. */
  webLabel: string;
  /** Descrição longa para tooltip/aria. */
  description: string;
}

const LABELS: Record<RuntimeKind, Omit<RuntimeContext, "kind" | "schedulersEnabled">> = {
  local: {
    label: "local",
    webLabel: "Web app local",
    description: "Executando como console local",
  },
  kubernetes: {
    label: "cluster",
    webLabel: "Web app no cluster",
    description: "Executando como pod no Kubernetes",
  },
};

/**
 * Detecta onde o processo roda. O kubelet injeta `KUBERNETES_SERVICE_HOST` em
 * todo pod; `KUBE_NODE_MANAGER_RUNTIME` permite forçar o rótulo quando o app
 * roda em um container Docker comum.
 */
export function detectRuntimeContext(
  env: Record<string, string | undefined> = process.env,
): RuntimeContext {
  const kind = resolveRuntimeKind(env);
  return {
    kind,
    schedulersEnabled: env.KUBE_NODE_MANAGER_DISABLE_SCHEDULERS !== "1",
    ...LABELS[kind],
  };
}

function resolveRuntimeKind(
  env: Record<string, string | undefined>,
): RuntimeKind {
  const explicit = env.KUBE_NODE_MANAGER_RUNTIME?.trim().toLowerCase();
  if (explicit === "local" || explicit === "kubernetes") {
    return explicit;
  }
  return env.KUBERNETES_SERVICE_HOST?.trim() ? "kubernetes" : "local";
}
