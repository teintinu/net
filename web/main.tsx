import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Activity,
  AlertCircle,
  ArrowDownToLine,
  Check,
  ChevronDown,
  CircleHelp,
  Cloud,
  Command,
  Cpu,
  Database,
  HardDrive,
  LoaderCircle,
  Plus,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  Trash2,
  X,
  Wrench,
  Copy,
} from "lucide-react";

type Role = "control-plane" | "worker";
type SshStatus = { state: "online" | "not-configured" | "offline"; detail?: string };
type KubernetesStatus = "Ready" | "Não Ready" | "Não ingressado" | "Não instalado" | "desconhecido";

interface Node {
  host: string;
  user: string;
  port: number;
  role: Role;
  createdAt: string;
  updatedAt: string;
  status: {
    ssh: SshStatus;
    kubernetes: KubernetesStatus;
  };
}

interface DashboardResponse {
  nodes: Node[];
  network: {
    total: number;
    sshOnline: number;
    sshOffline: number;
    sshNotConfigured: number;
    kubernetesReady: number;
    kubernetesUnknown: number;
  };
}

interface ApiError {
  error?: string;
  code?: string;
  fingerprints?: string[];
  host?: string;
  message?: string;
  recovery?: string;
}

interface SshKeyStatus {
  generated: boolean;
  publicKey?: string;
}

interface PreparationOperation {
  id: string;
  nodeHost: string;
  status: "running" | "succeeded" | "failed";
  phase: string;
  message: string;
  steps: PreparationStep[];
  error?: {
    code: string;
    message: string;
    recovery: string;
  };
}

interface PreparationStep {
  stepId: "ssh-access" | "system-check" | "firewall" | "k3s-install" | "cluster-ready";
  state: "running" | "completed" | "skipped" | "failed";
  phase: string;
  message: string;
}

interface AddNodeForm {
  host: string;
  user: string;
  port: string;
}

const emptyForm: AddNodeForm = { host: "", user: "", port: "22" };

function wait(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }

    const finish = () => {
      window.clearTimeout(timeout);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timeout = window.setTimeout(finish, milliseconds);
    signal.addEventListener("abort", finish, { once: true });
  });
}

function App() {
  const [dashboard, setDashboard] = useState<DashboardResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [filterErrors, setFilterErrors] = useState(false);
  const [query, setQuery] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const [form, setForm] = useState<AddNodeForm>(emptyForm);
  const [submitting, setSubmitting] = useState(false);
  const [fingerprints, setFingerprints] = useState<string[]>([]);
  const [fingerprintConfirmed, setFingerprintConfirmed] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Node | null>(null);
  const [prepareTarget, setPrepareTarget] = useState<Node | null>(null);
  const [preparation, setPreparation] = useState<PreparationOperation | null>(null);
  const [preparationError, setPreparationError] = useState("");
  const [preparing, setPreparing] = useState(false);
  const [awaitingSsh, setAwaitingSsh] = useState(false);
  const preparationAbortRef = useRef<AbortController | null>(null);
  const automaticPreparationHostRef = useRef<string | null>(null);
  const [sshKeyOpen, setSshKeyOpen] = useState(false);
  const [sshKeyStatus, setSshKeyStatus] = useState<SshKeyStatus>({ generated: false });
  const [sshKeyBusy, setSshKeyBusy] = useState(false);
  const [sshKeyCopied, setSshKeyCopied] = useState(false);

  const refresh = useCallback(async (initial = false) => {
    if (initial) setLoading(true);
    else setRefreshing(true);
    try {
      const response = await fetch("/api/nodes", { cache: "no-store" });
      const body = await response.json() as DashboardResponse | ApiError;
      if (!response.ok) {
        throw new Error(("error" in body && body.error) || "Não foi possível carregar os nós.");
      }
      setDashboard(body as DashboardResponse);
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Erro inesperado ao carregar nós.");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void refresh(true);
    void fetch("/api/ssh-key", { cache: "no-store" })
      .then(async (response) => {
        const body = await response.json() as SshKeyStatus & ApiError;
        if (!response.ok) throw new Error(body.error || "Não foi possível consultar a chave SSH.");
        setSshKeyStatus(body);
      })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : "Não foi possível consultar a chave SSH.");
      });
    const interval = window.setInterval(() => void refresh(), 30_000);
    return () => window.clearInterval(interval);
  }, [refresh]);

  async function generateSshKey() {
    setSshKeyBusy(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/ssh-key", { method: "POST" });
      const body = await response.json() as SshKeyStatus & ApiError;
      if (!response.ok || !body.publicKey) throw new Error(formatApiError(body));
      setSshKeyStatus(body);
      setNotice("Chave SSH própria do app criada. Cadastre a chave pública em cada VPS.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível gerar a chave SSH.");
    } finally {
      setSshKeyBusy(false);
    }
  }

  async function copySshPublicKey() {
    if (!sshKeyStatus.publicKey) return;
    try {
      await navigator.clipboard.writeText(sshKeyStatus.publicKey);
      setSshKeyCopied(true);
      window.setTimeout(() => setSshKeyCopied(false), 1800);
    } catch {
      setError("Não foi possível copiar automaticamente. Selecione e copie a chave pública exibida.");
    }
  }

  const nodes = dashboard?.nodes ?? [];
  const currentPrepareTarget = prepareTarget
    ? nodes.find((node) => node.host === prepareTarget.host) ?? prepareTarget
    : null;
  const visibleNodes = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    return nodes.filter((node) => {
      const matchesQuery =
        normalizedQuery === "" ||
        node.host.toLowerCase().includes(normalizedQuery) ||
        node.host.toLowerCase().includes(normalizedQuery);
      const matchesError = !filterErrors || node.status.ssh.state !== "online";
      return matchesQuery && matchesError;
    });
  }, [filterErrors, nodes, query]);

  async function submitNode(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitting(true);
    setError("");
    setNotice("");
    try {
      const payload: Record<string, unknown> = {
        host: form.host.trim(),
        user: form.user.trim(),
        port: Number(form.port || "22"),
      };
      if (fingerprints.length > 0) {
        if (!fingerprintConfirmed) {
          throw new Error("Confirme que verificou o fingerprint por um canal confiável.");
        }
        payload.approvedFingerprint = fingerprints[0];
      }
      const response = await fetch("/api/nodes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body = await response.json() as ApiError & { node?: Node };
      if (response.status === 428 && body.code === "HOST_KEY_CONFIRMATION_REQUIRED") {
        setFingerprints(body.fingerprints ?? []);
        setFingerprintConfirmed(false);
        setError("");
        return;
      }
      if (!response.ok) throw new Error(formatApiError(body));
      setNotice(`Nó ${body.node?.host ?? form.host} adicionado ao inventário.`);
      resetAddForm();
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Erro inesperado ao adicionar nó.");
    } finally {
      setSubmitting(false);
    }
  }

  function resetAddForm() {
    setAddOpen(false);
    setForm(emptyForm);
    setFingerprints([]);
    setFingerprintConfirmed(false);
  }

  async function makeControlPlane(node: Node) {
    setError("");
    setNotice("");
    try {
      const response = await fetch(`/api/nodes/${encodeURIComponent(node.host)}/control-plane`, {
        method: "PUT",
      });
      const body = await response.json() as ApiError;
      if (!response.ok) throw new Error(formatApiError(body));
      setNotice(`${node.host} definido como control plane no inventário local.`);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Erro inesperado.");
    }
  }

  async function removeNode() {
    if (!deleteTarget) return;
    setError("");
    setNotice("");
    try {
      const response = await fetch(`/api/nodes/${encodeURIComponent(deleteTarget.host)}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmed: true }),
      });
      const body = await response.json() as ApiError;
      if (!response.ok) throw new Error(formatApiError(body));
      setNotice(`Cadastro de ${deleteTarget.host} removido. VPS, cluster e DNS não foram alterados.`);
      setDeleteTarget(null);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Erro inesperado.");
    }
  }

  async function prepareNode() {
    if (!prepareTarget) return;
    const target = nodes.find((node) => node.host === prepareTarget.host) ?? prepareTarget;
    if (!sshKeyStatus.generated) {
      setPreparationError("Gere a chave SSH do app e cadastre a chave pública no VPS antes de validar o acesso.");
      return;
    }
    const abortController = new AbortController();
    preparationAbortRef.current = abortController;
    setPreparing(true);
    setPreparation(null);
    setPreparationError("");
    setError("");
    setNotice("");
    try {
      while (!abortController.signal.aborted) {
        const startResponse = await fetch(
          `/api/nodes/${encodeURIComponent(target.host)}/prepare`,
          { method: "POST", signal: abortController.signal },
        );
        const startBody = await startResponse.json() as ApiError & {
          operation?: PreparationOperation;
        };
        if (!startResponse.ok || !startBody.operation) {
          throw new Error(formatApiError(startBody));
        }

        let current = startBody.operation;
        setPreparation(current);
        while (current.status === "running") {
          await wait(1200, abortController.signal);
          if (abortController.signal.aborted) return;
          const statusResponse = await fetch(
            `/api/operations/${encodeURIComponent(current.id)}`,
            { cache: "no-store", signal: abortController.signal },
          );
          const statusBody = await statusResponse.json() as ApiError & {
            operation?: PreparationOperation;
          };
          if (!statusResponse.ok || !statusBody.operation) {
            throw new Error(formatApiError(statusBody));
          }
          current = statusBody.operation;
          setPreparation(current);
        }

        if (abortController.signal.aborted) return;
        if (
          current.status === "failed" &&
          current.error?.code === "SSH_AUTHENTICATION_FAILED"
        ) {
          setPreparation(current);
          setPreparationError(
            `${current.error.message} ${current.error.recovery} O app verificará o acesso novamente e continuará automaticamente quando a chave estiver autorizada.`,
          );
          setAwaitingSsh(true);
          const sshReady = await waitForSshAccess(
            target.host,
            abortController.signal,
            (nextDashboard) => setDashboard(nextDashboard),
          );
          setAwaitingSsh(false);
          if (!sshReady || abortController.signal.aborted) return;
          setPreparation(null);
          setPreparationError("");
          continue;
        }
        if (current.status === "failed") {
          setPreparationError(
            current.error
              ? `${current.error.message} ${current.error.recovery}`
              : current.message,
          );
          return;
        }
        setPreparationError("");
        await refresh();
        return;
      }
    } catch (cause) {
      if (!abortController.signal.aborted) {
        setPreparationError(cause instanceof Error ? cause.message : "Erro inesperado ao preparar o nó.");
      }
    } finally {
      if (preparationAbortRef.current === abortController) {
        preparationAbortRef.current = null;
      }
      setAwaitingSsh(false);
      setPreparing(false);
    }
  }

  async function waitForSshAccess(
    host: string,
    signal: AbortSignal,
    onDashboard: (nextDashboard: DashboardResponse) => void,
  ): Promise<boolean> {
    while (!signal.aborted) {
      await wait(3000, signal);
      if (signal.aborted) return false;
      const response = await fetch("/api/nodes", {
        cache: "no-store",
        signal,
      });
      const body = await response.json() as DashboardResponse | ApiError;
      if (!response.ok) {
        throw new Error(
          "error" in body
            ? formatApiError(body)
            : "Não foi possível verificar o status SSH do nó.",
        );
      }
      if (!("nodes" in body)) {
        throw new Error(formatApiError(body));
      }
      onDashboard(body);
      const node = body.nodes.find((candidate) => candidate.host === host);
      if (!node) throw new Error(`O nó ${host} não existe mais no inventário.`);
      if (node.status.ssh.state === "online") return true;
    }
    return false;
  }

  function closePreparation() {
    preparationAbortRef.current?.abort();
    preparationAbortRef.current = null;
    automaticPreparationHostRef.current = null;
    setPrepareTarget(null);
    setAwaitingSsh(false);
  }

  useEffect(() => {
    if (
      !prepareTarget ||
      !sshKeyStatus.generated ||
      automaticPreparationHostRef.current === prepareTarget.host
    ) {
      return;
    }
    automaticPreparationHostRef.current = prepareTarget.host;
    void prepareNode();
  }, [prepareTarget?.host, sshKeyStatus.generated]);

  const onlineCount = dashboard?.network.sshOnline ?? 0;
  const offlineCount = dashboard?.network.sshOffline ?? 0;
  const sshNotConfiguredCount = dashboard?.network.sshNotConfigured ?? 0;

  return (
    <main className="min-h-screen px-4 py-6 text-slate-100 sm:px-8 sm:py-10">
      <div className="mx-auto max-w-7xl">
        <header className="mb-9 flex flex-wrap items-center justify-between gap-5">
          <div className="flex items-center gap-3">
            <div className="flex size-11 items-center justify-center rounded-2xl border border-emerald-400/20 bg-emerald-400/10 text-emerald-300">
              <Command size={22} strokeWidth={1.8} />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-lg font-semibold tracking-tight">node<span className="text-emerald-300">craft</span></h1>
                <span className="rounded-full border border-slate-700 bg-slate-900 px-2 py-0.5 text-[10px] font-medium uppercase tracking-[0.16em] text-slate-400">local</span>
              </div>
              <p className="mt-0.5 text-xs text-slate-500">Kubernetes infrastructure manager</p>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => { setSshKeyOpen(true); setError(""); }}
              className="inline-flex items-center gap-2 rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2.5 text-sm font-medium text-slate-200 transition hover:border-slate-600 hover:bg-slate-800"
            >
              <ShieldCheck size={15} />
              Acesso SSH
            </button>
            <div className="hidden items-center gap-2 rounded-full border border-slate-800 bg-slate-900/70 px-3 py-2 text-xs text-slate-400 sm:flex">
              <span className="size-1.5 rounded-full bg-emerald-400 shadow-[0_0_10px_#34d399]" />
              Web app local
            </div>
            <button
              type="button"
              onClick={() => void refresh()}
              disabled={refreshing}
              className="inline-flex items-center gap-2 rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2.5 text-sm font-medium text-slate-200 transition hover:border-slate-600 hover:bg-slate-800 disabled:opacity-60"
            >
              <RefreshCw size={15} className={refreshing ? "animate-spin" : ""} />
              Atualizar
            </button>
            <button
              type="button"
              onClick={() => { setAddOpen(true); setError(""); setFingerprints([]); }}
              className="inline-flex items-center gap-2 rounded-xl bg-emerald-400 px-4 py-2.5 text-sm font-semibold text-slate-950 shadow-lg shadow-emerald-950/30 transition hover:bg-emerald-300"
            >
              <Plus size={17} />
              Adicionar nó
            </button>
          </div>
        </header>

        <section className="mb-8 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <StatCard
            icon={<Server size={17} />}
            label="Nós cadastrados"
            value={dashboard?.network.total ?? (loading ? "—" : 0)}
            caption="no inventário local"
            tone="slate"
          />
          <StatCard
            icon={<Activity size={17} />}
            label="SSH acessível"
            value={loading ? "—" : onlineCount}
            caption={dashboard ? `${sshNotConfiguredCount} não configurado · ${offlineCount} offline` : "checando conectividade"}
            tone="emerald"
          />
          <StatCard
            icon={<ShieldCheck size={17} />}
            label="Kubernetes Ready"
            value={loading ? "—" : dashboard?.network.kubernetesReady ?? 0}
            caption="nós Ready no cluster"
            tone="blue"
          />
          <StatCard
            icon={<Cloud size={17} />}
            label="Rede do cluster"
            value={nodes.length === 0 ? "—" : `${onlineCount}/${nodes.length}`}
            caption="nós respondendo por SSH"
            tone="violet"
          />
        </section>

        {(error || notice) && (
          <div className={`mb-5 flex items-start gap-3 rounded-xl border px-4 py-3 text-sm ${error ? "border-rose-400/20 bg-rose-400/5 text-rose-200" : "border-emerald-400/20 bg-emerald-400/5 text-emerald-200"}`}>
            {error ? <AlertCircle size={17} className="mt-0.5 shrink-0" /> : <Check size={17} className="mt-0.5 shrink-0" />}
            <span className="flex-1">{error || notice}</span>
            <button type="button" onClick={() => { setError(""); setNotice(""); }} aria-label="Fechar mensagem" className="text-current/70 hover:text-current">
              <X size={16} />
            </button>
          </div>
        )}

        <section className="overflow-hidden rounded-2xl border border-slate-800/90 bg-slate-900/55 shadow-2xl shadow-black/20">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800/80 px-5 py-5 sm:px-6">
            <div>
              <div className="flex items-center gap-2.5">
                <h2 className="text-base font-semibold text-slate-100">Nós do cluster</h2>
                <span className="rounded-md border border-slate-700/80 bg-slate-800/70 px-2 py-0.5 text-xs tabular-nums text-slate-400">{nodes.length}</span>
              </div>
              <p className="mt-1 text-xs text-slate-500">Conectividade SSH e estado Kubernetes</p>
            </div>
            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
              <label className="flex min-w-48 flex-1 items-center gap-2 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 sm:flex-none">
                <Search size={15} className="text-slate-500" />
                <input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Buscar nó..."
                  aria-label="Buscar nó"
                  className="w-full bg-transparent text-xs text-slate-200 outline-none placeholder:text-slate-600 sm:w-36"
                />
              </label>
              <button
                type="button"
                onClick={() => setFilterErrors((value) => !value)}
                aria-pressed={filterErrors}
                className={`inline-flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium transition ${filterErrors ? "border-rose-400/30 bg-rose-400/10 text-rose-200" : "border-slate-800 bg-slate-950/60 text-slate-400 hover:text-slate-200"}`}
              >
                <AlertCircle size={14} />
                Erros SSH
                <span className={`tabular-nums ${offlineCount + sshNotConfiguredCount > 0 ? "text-rose-300" : "text-slate-500"}`}>{offlineCount + sshNotConfiguredCount}</span>
              </button>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full min-w-190 border-collapse text-left">
              <thead>
                <tr className="border-b border-slate-800/70 bg-slate-950/25 text-[10px] font-semibold uppercase tracking-[0.16em] text-slate-500">
                  <th className="px-6 py-3.5">Nó</th>
                  <th className="px-4 py-3.5">Usuário</th>
                  <th className="px-4 py-3.5">SSH</th>
                  <th className="px-4 py-3.5">K8S</th>
                  <th className="px-5 py-3.5 text-right">Ações</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {loading && nodes.length === 0 ? (
                  <tr><td colSpan={5} className="py-20 text-center text-sm text-slate-500"><LoaderCircle size={19} className="mx-auto mb-3 animate-spin text-emerald-300" />Verificando os nós cadastrados...</td></tr>
                ) : visibleNodes.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-6 py-20 text-center">
                      <div className="mx-auto flex size-11 items-center justify-center rounded-2xl border border-slate-800 bg-slate-950 text-slate-500">
                        {filterErrors || query ? <Search size={19} /> : <Server size={19} />}
                      </div>
                      <p className="mt-4 text-sm font-medium text-slate-300">{filterErrors || query ? "Nenhum nó corresponde ao filtro" : "Nenhum nó cadastrado ainda"}</p>
                      <p className="mt-1 text-xs text-slate-500">{filterErrors || query ? "Tente outra busca ou limpe o filtro de erros." : "Adicione o primeiro hostname para começar a montar sua rede."}</p>
                      {!filterErrors && !query && <button type="button" onClick={() => setAddOpen(true)} className="mt-5 inline-flex items-center gap-2 rounded-lg bg-emerald-400 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-300"><Plus size={14} />Adicionar primeiro nó</button>}
                    </td>
                  </tr>
                ) : visibleNodes.map((node) => (
                  <NodeRow
                    key={node.host}
                    node={node}
                    busy={refreshing || preparing}
                    onControlPlane={() => void makeControlPlane(node)}
                    onDelete={() => setDeleteTarget(node)}
                    onPrepare={() => {
                      automaticPreparationHostRef.current = null;
                      setPrepareTarget(node);
                      setPreparation(null);
                      setPreparationError("");
                      setError("");
                    }}
                    preparing={preparing && prepareTarget?.host === node.host}
                  />
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/70 bg-slate-950/20 px-5 py-3.5 text-[11px] text-slate-500 sm:px-6">
            <span>Atualização automática a cada 30 segundos</span>
            <span className="inline-flex items-center gap-1.5"><CircleHelp size={13} />{dashboard?.network.kubernetesUnknown ? "Kubernetes parcialmente desconhecido" : "Estado Kubernetes consultado pelo kubectl"}</span>
          </div>
        </section>

        <footer className="mt-6 flex flex-wrap items-center justify-between gap-3 px-1 text-[11px] text-slate-600">
          <span>kube-node-manager <span className="px-1.5">·</span> inventário persistido localmente</span>
          <span className="inline-flex items-center gap-1.5"><Database size={12} />Seus servidores não são alterados sem ação explícita</span>
        </footer>
      </div>

      {addOpen && (
        <Modal title="Adicionar nó" description="Informe o hostname DNS. O app usa o mesmo valor como nome do nó." onClose={resetAddForm}>
          <form onSubmit={(event) => void submitNode(event)} className="space-y-4">
            <Field label="Hostname DNS" hint="Não informe IP. Ex.: node1.hoda5.com">
              <input autoFocus required value={form.host} onChange={(event) => setForm({ ...form, host: event.target.value })} placeholder="node1.hoda5.com" className="form-input" />
            </Field>
            <div className="grid gap-4 sm:grid-cols-[1fr_130px]">
              <Field label="Usuário SSH">
                <input required value={form.user} onChange={(event) => setForm({ ...form, user: event.target.value })} placeholder="admin" className="form-input" />
              </Field>
              <Field label="Porta">
                <input type="number" min="1" max="65535" value={form.port} onChange={(event) => setForm({ ...form, port: event.target.value })} className="form-input" />
              </Field>
            </div>
            {fingerprints.length > 0 && (
              <div className="rounded-xl border border-amber-400/25 bg-amber-400/5 p-4">
                <div className="flex items-center gap-2 text-sm font-medium text-amber-200"><ShieldCheck size={16} />Confirme a identidade SSH</div>
                <p className="mt-2 text-xs leading-relaxed text-amber-100/70">Compare o fingerprint abaixo com um canal confiável, como o console da Hostinger. Não aceite se não conseguir verificá-lo.</p>
                <div className="mt-3 space-y-2 rounded-lg bg-slate-950/70 p-3 font-mono text-[11px] text-slate-200">
                  {fingerprints.map((fingerprint) => <div key={fingerprint} className="break-all">{fingerprint}</div>)}
                </div>
                <label className="mt-3 flex cursor-pointer items-start gap-2 text-xs text-slate-300">
                  <input type="checkbox" checked={fingerprintConfirmed} onChange={(event) => setFingerprintConfirmed(event.target.checked)} className="mt-0.5 accent-emerald-400" />
                  Verifiquei o fingerprint por um canal confiável e autorizo salvá-lo em `known_hosts`.
                </label>
              </div>
            )}
            {error && <p role="alert" className="text-xs text-rose-300">{error}</p>}
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={resetAddForm} className="rounded-lg border border-slate-700 px-4 py-2.5 text-sm text-slate-300 hover:bg-slate-800">Cancelar</button>
              <button type="submit" disabled={submitting || (fingerprints.length > 0 && !fingerprintConfirmed)} className="inline-flex items-center gap-2 rounded-lg bg-emerald-400 px-4 py-2.5 text-sm font-semibold text-slate-950 hover:bg-emerald-300 disabled:cursor-not-allowed disabled:opacity-50">
                {submitting && <LoaderCircle size={15} className="animate-spin" />}
                {fingerprints.length > 0 ? "Confiar e adicionar" : "Continuar"}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {deleteTarget && (
        <Modal title="Excluir cadastro do nó?" description={`Você está prestes a remover ${deleteTarget.host} do inventário local.`} onClose={() => setDeleteTarget(null)}>
          <div className="rounded-xl border border-rose-400/20 bg-rose-400/5 p-4 text-sm leading-relaxed text-rose-100/80">
            Esta ação não desliga nem formata o VPS, não remove o nó do Kubernetes e não altera DNS.
            {deleteTarget.role === "control-plane" && nodes.length > 1 && <p className="mt-2 font-medium text-rose-200">Defina outro control plane antes de excluir este nó.</p>}
          </div>
          <div className="mt-5 flex justify-end gap-2">
            <button type="button" onClick={() => setDeleteTarget(null)} className="rounded-lg border border-slate-700 px-4 py-2.5 text-sm text-slate-300 hover:bg-slate-800">Cancelar</button>
            <button type="button" disabled={deleteTarget.role === "control-plane" && nodes.length > 1} onClick={() => void removeNode()} className="inline-flex items-center gap-2 rounded-lg bg-rose-400 px-4 py-2.5 text-sm font-semibold text-slate-950 hover:bg-rose-300 disabled:cursor-not-allowed disabled:opacity-40"><Trash2 size={15} />Excluir cadastro</button>
          </div>
        </Modal>
      )}

      {currentPrepareTarget && (
        <Modal
          title={preparing ? "Preparando nó" : preparation?.status === "succeeded" ? "Wizard concluído" : "Preparar nó"}
          description={`${currentPrepareTarget.host} será configurado como ${currentPrepareTarget.role === "control-plane" ? "control plane" : "worker"} do cluster K3s.`}
          onClose={() => { if (!preparing || awaitingSsh) closePreparation(); }}
        >
          <div className="space-y-4">
            {currentPrepareTarget.status.ssh.state === "online" ? (
              <section className="rounded-xl border border-emerald-400/20 bg-emerald-400/5 p-4 text-xs leading-relaxed text-emerald-100/80">
                <h3 className="font-semibold text-emerald-200">Etapa manual · SSH já validado</h3>
                <p className="mt-1.5">
                  O acesso SSH já está configurado. O app vai revalidá-lo e seguir automaticamente para as próximas etapas.
                </p>
              </section>
            ) : (
              <section className="rounded-xl border border-amber-400/20 bg-amber-400/5 p-4">
                <h3 className="text-sm font-semibold text-amber-100">
                  {awaitingSsh ? "Aguardando ação manual · autorizar SSH" : "Etapa manual · autorizar SSH"}
                </h3>
                <p className="mt-1.5 text-xs leading-relaxed text-amber-100/75">
                  {awaitingSsh
                    ? `Cadastre a chave pública para o usuário ${currentPrepareTarget.user} no VPS. O app verificará o acesso periodicamente e continuará automaticamente assim que a autenticação funcionar.`
                    : sshKeyStatus.generated
                      ? `Cadastre a chave pública abaixo para o usuário ${currentPrepareTarget.user} no VPS. O app validará o acesso e continuará automaticamente quando estiver autorizado.`
                      : "Gere a chave SSH do app e cadastre a chave pública no usuário SSH deste VPS. A preparação começará automaticamente após a geração da chave."}
                </p>
                {sshKeyStatus.publicKey && (
                  <div className="mt-3 space-y-2">
                    <code className="block break-all rounded-lg border border-slate-700 bg-slate-950 p-3 text-[11px] leading-relaxed text-emerald-200">{sshKeyStatus.publicKey}</code>
                    <button type="button" onClick={() => void copySshPublicKey()} className="inline-flex items-center gap-2 rounded-lg border border-slate-700 px-3 py-2 text-xs text-slate-200 hover:bg-slate-800">
                      <Copy size={13} />{sshKeyCopied ? "Copiada" : "Copiar chave pública"}
                    </button>
                  </div>
                )}
                {!sshKeyStatus.generated && (
                  <button type="button" onClick={() => void generateSshKey()} disabled={sshKeyBusy} className="mt-3 inline-flex items-center gap-2 rounded-lg bg-emerald-400 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-300 disabled:opacity-50">
                    {sshKeyBusy ? <LoaderCircle size={14} className="animate-spin" /> : <ShieldCheck size={14} />}
                    Gerar chave SSH do app
                  </button>
                )}
              </section>
            )}

            <ol aria-live="polite" className="space-y-2">
              {([
                ["ssh-access", "Validar acesso SSH"],
                ["system-check", "Validar requisitos do Linux"],
                ["firewall", "Validar e configurar firewall"],
                ["k3s-install", currentPrepareTarget.role === "control-plane" ? "Instalar K3s" : "Ingressar como worker"],
                ["cluster-ready", "Validar estado no Kubernetes"],
              ] as const).map(([stepId, label]) => {
                const step = preparation?.steps.find((item) => item.stepId === stepId);
                const stepState = step?.state ?? "pending";
                return (
                  <li key={stepId} className="flex items-start gap-3 rounded-lg border border-slate-800 bg-slate-950/40 p-3">
                    <span className={`mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full ${stepState === "completed" || stepState === "skipped" ? "bg-emerald-400/15 text-emerald-300" : stepState === "failed" ? "bg-rose-400/15 text-rose-300" : stepState === "running" ? "bg-sky-400/15 text-sky-300" : "bg-slate-800 text-slate-500"}`}>
                      {stepState === "failed"
                        ? <AlertCircle size={12} />
                        : stepState === "completed" || stepState === "skipped"
                        ? <Check size={12} />
                        : stepState === "running"
                          ? <LoaderCircle size={12} className="animate-spin" />
                          : <span className="text-[10px]">{stepId === "ssh-access" ? 1 : stepId === "system-check" ? 2 : stepId === "firewall" ? 3 : stepId === "k3s-install" ? 4 : 5}</span>}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-medium text-slate-200">{label}</span>
                        <span className={`text-[10px] uppercase tracking-wide ${stepState === "completed" || stepState === "skipped" ? "text-emerald-300" : stepState === "failed" ? "text-rose-300" : stepState === "running" ? "text-sky-300" : "text-slate-600"}`}>
                          {stepState === "completed" || stepState === "skipped" ? "Validado" : stepState === "failed" ? "Falhou" : stepState === "running" ? "Em andamento" : "Pendente"}
                        </span>
                      </div>
                      {step?.message && <p className="mt-1 text-[11px] leading-relaxed text-slate-400">{step.message}</p>}
                    </div>
                  </li>
                );
              })}
            </ol>

            {preparationError && (
              <div
                role={awaitingSsh ? "status" : "alert"}
                className={`rounded-xl border p-3 text-xs leading-relaxed ${awaitingSsh ? "border-amber-400/20 bg-amber-400/5 text-amber-100" : "border-rose-400/20 bg-rose-400/5 text-rose-200"}`}
              >
                {preparationError}
              </div>
            )}
            {preparation?.status === "succeeded" && (
              <div className="rounded-xl border border-emerald-400/20 bg-emerald-400/5 p-3 text-xs leading-relaxed text-emerald-200">
                {preparation.message}
              </div>
            )}
            <p className="text-[11px] leading-relaxed text-slate-500">
              O app valida cada etapa e avança automaticamente quando está tudo certo; etapas já concluídas são puladas. Só aguarda quando há um problema ou uma ação manual pendente. A preparação pode alterar UFW, instalar serviços e iniciar K3s. Não altera o firewall de rede do provedor nem o DNS.
            </p>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={closePreparation}
                disabled={preparing && !awaitingSsh}
                className="rounded-lg border border-slate-700 px-4 py-2.5 text-sm text-slate-300 hover:bg-slate-800 disabled:opacity-50"
              >
                {awaitingSsh
                  ? "Cancelar espera"
                  : preparation?.status === "succeeded"
                    ? "Fechar"
                    : "Cancelar"}
              </button>
            </div>
          </div>
        </Modal>
      )}

      {sshKeyOpen && (
        <Modal
          title="Configurar acesso SSH"
          description="O app usa uma identidade SSH própria, persistida no volume Docker."
          onClose={() => setSshKeyOpen(false)}
        >
          <div className="space-y-4">
            <p className="text-sm leading-relaxed text-slate-300">
              {sshKeyStatus.generated
                ? "Adicione esta chave pública ao usuário SSH de cada VPS. O app não lê nem usa as chaves deste computador."
                : "Gere uma chave pública e adicione-a ao usuário SSH de cada VPS. O app não lê nem usa as chaves deste computador."}
            </p>
            {sshKeyStatus.generated && sshKeyStatus.publicKey ? (
              <>
                <div className="rounded-xl border border-slate-700 bg-slate-950 p-3">
                  <code className="block break-all text-xs leading-relaxed text-emerald-200">{sshKeyStatus.publicKey}</code>
                </div>
                <div className="flex justify-end">
                  <button type="button" onClick={() => void copySshPublicKey()} className="inline-flex items-center gap-2 rounded-lg border border-slate-700 px-3.5 py-2.5 text-sm text-slate-200 hover:bg-slate-800">
                    <Copy size={14} />{sshKeyCopied ? "Copiada" : "Copiar chave pública"}
                  </button>
                </div>
                <div className="rounded-xl border border-sky-400/20 bg-sky-400/5 p-4 text-xs leading-relaxed text-sky-100/80">
                  No painel do provedor, cole esta chave SSH pública no VPS, para o mesmo usuário informado no cadastro do nó. Depois atualize o painel para testar a conexão. Mantenha a confirmação de fingerprint SSH habilitada.
                </div>
              </>
            ) : (
              <>
                <div className="rounded-xl border border-amber-400/20 bg-amber-400/5 p-4 text-xs leading-relaxed text-amber-100/80">
                  A chave privada será criada dentro do container com permissão restrita e guardada no volume persistente. Somente a chave pública será exibida. Remover o volume Docker apagará a identidade e exigirá cadastrar outra chave pública nos VPS.
                </div>
                <div className="flex justify-end">
                  <button type="button" onClick={() => void generateSshKey()} disabled={sshKeyBusy} className="inline-flex items-center gap-2 rounded-lg bg-emerald-400 px-4 py-2.5 text-sm font-semibold text-slate-950 hover:bg-emerald-300 disabled:opacity-50">
                    {sshKeyBusy ? <LoaderCircle size={15} className="animate-spin" /> : <ShieldCheck size={15} />}
                    Gerar chave SSH do app
                  </button>
                </div>
              </>
            )}
          </div>
        </Modal>
      )}
    </main>
  );
}

function StatCard({
  icon,
  label,
  value,
  caption,
  tone,
}: {
  icon: React.ReactNode;
  label: string;
  value: string | number;
  caption: string;
  tone: "slate" | "emerald" | "blue" | "violet";
}) {
  const tones = {
    slate: "border-slate-700/70 bg-slate-800/60 text-slate-300",
    emerald: "border-emerald-400/15 bg-emerald-400/10 text-emerald-300",
    blue: "border-sky-400/15 bg-sky-400/10 text-sky-300",
    violet: "border-violet-400/15 bg-violet-400/10 text-violet-300",
  };
  return (
    <div className="rounded-2xl border border-slate-800/90 bg-slate-900/55 p-5 shadow-lg shadow-black/10">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-slate-400">{label}</span>
        <span className={`flex size-8 items-center justify-center rounded-xl border ${tones[tone]}`}>{icon}</span>
      </div>
      <div className="mt-4 flex items-end justify-between gap-2">
        <strong className="text-3xl font-semibold tracking-tight text-slate-100">{value}</strong>
        <span className="pb-1 text-right text-[11px] text-slate-500">{caption}</span>
      </div>
    </div>
  );
}

function NodeRow({
  node,
  busy,
  onControlPlane,
  onDelete,
  onPrepare,
  preparing,
}: {
  node: Node;
  busy: boolean;
  onControlPlane: () => void;
  onDelete: () => void;
  onPrepare: () => void;
  preparing: boolean;
}) {
  const [roleTooltipPosition, setRoleTooltipPosition] = useState<{
    left: number;
    top: number;
    placeBelow: boolean;
    width: number;
  } | null>(null);
  const sshState = node.status.ssh.state;
  const sshLabel = sshState === "online"
    ? "Online"
    : sshState === "not-configured"
      ? "Não configurado"
      : "Offline";

  function showRoleTooltip(button: HTMLButtonElement) {
    const bounds = button.getBoundingClientRect();
    const margin = 12;
    const width = Math.min(208, window.innerWidth - margin * 2);
    const left = Math.max(
      margin,
      Math.min(
        bounds.left + bounds.width / 2 - width / 2,
        window.innerWidth - width - margin,
      ),
    );
    const estimatedTooltipHeight = 72;
    const placeBelow =
      bounds.top < estimatedTooltipHeight + margin &&
      bounds.bottom + estimatedTooltipHeight + margin < window.innerHeight;
    setRoleTooltipPosition({
      left,
      top: placeBelow ? bounds.bottom + 8 : bounds.top - 8,
      placeBelow,
      width,
    });
  }

  return (
    <tr className="group transition hover:bg-slate-800/25">
      <td className="px-6 py-4">
        <div className="flex items-center gap-3">
          <div
            onMouseLeave={() => setRoleTooltipPosition(null)}
            className={`group/role relative flex size-9 items-center justify-center rounded-xl border ${node.role === "control-plane" ? "border-violet-400/20 bg-violet-400/10 text-violet-300" : "border-slate-700 bg-slate-800/70 text-slate-300"}`}
          >
            <button
              type="button"
              aria-label={node.role === "control-plane" ? "Control plane: coordena o cluster Kubernetes" : "Worker: executa workloads do cluster"}
              onMouseEnter={(event) => showRoleTooltip(event.currentTarget)}
              onFocus={(event) => showRoleTooltip(event.currentTarget)}
              onBlur={() => setRoleTooltipPosition(null)}
              className="flex size-full items-center justify-center rounded-[inherit] outline-none focus-visible:ring-2 focus-visible:ring-emerald-300"
            >
              {node.role === "control-plane" ? <Cpu size={16} /> : <HardDrive size={16} />}
            </button>
            {roleTooltipPosition && (
              <span
                role="tooltip"
                className="fixed z-50 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-center text-[11px] leading-relaxed text-slate-200 shadow-xl"
                style={{
                  left: roleTooltipPosition.left,
                  top: roleTooltipPosition.top,
                  width: roleTooltipPosition.width,
                  transform: roleTooltipPosition.placeBelow ? "none" : "translateY(-100%)",
                }}
              >
                {node.role === "control-plane"
                  ? "Control plane: coordena o cluster Kubernetes e sua API."
                  : "Worker: executa as aplicações e workloads do cluster."}
              </span>
            )}
          </div>
          <div className="font-medium text-slate-200">{node.host}</div>
        </div>
      </td>
      <td className="px-4 py-4">
        <div className="text-sm text-slate-300">{node.user}</div>
        <div className="mt-0.5 text-xs text-slate-500">porta {node.port}</div>
      </td>
      <td className="px-4 py-4">
        <StatusBadge state={sshState} label={sshLabel} detail={node.status.ssh.detail} />
      </td>
      <td className="px-4 py-4">
        <KubernetesBadge status={node.status.kubernetes} />
      </td>
      <td className="px-5 py-4">
        <div className="flex justify-end gap-1 opacity-70 transition group-hover:opacity-100">
          <button type="button" onClick={onPrepare} disabled={busy || preparing} title="Preparar nó para Kubernetes" aria-label={`Preparar ${node.host} para Kubernetes`} className="rounded-lg p-2 text-emerald-300 transition hover:bg-emerald-400/10 hover:text-emerald-200 disabled:opacity-40">
            {preparing ? <LoaderCircle size={15} className="animate-spin" /> : <Wrench size={15} />}
          </button>
          {node.role !== "control-plane" && (
            <button type="button" onClick={onControlPlane} disabled={busy || preparing} title="Definir como control plane" aria-label={`Definir ${node.host} como control plane`} className="rounded-lg p-2 text-slate-500 transition hover:bg-violet-400/10 hover:text-violet-200 disabled:opacity-40">
              <ArrowDownToLine size={15} />
            </button>
          )}
          <button type="button" onClick={onDelete} title="Excluir do inventário" aria-label={`Excluir ${node.host}`} className="rounded-lg p-2 text-slate-500 transition hover:bg-rose-400/10 hover:text-rose-200">
            <Trash2 size={15} />
          </button>
          <button type="button" title="Mais opções" aria-label="Mais opções" className="rounded-lg p-2 text-slate-500 transition hover:bg-slate-700 hover:text-slate-200">
            <ChevronDown size={15} />
          </button>
        </div>
      </td>
    </tr>
  );
}

function StatusBadge({ state, label, detail }: { state: SshStatus["state"]; label: string; detail?: string }) {
  const colors = state === "online"
    ? "border-emerald-400/20 bg-emerald-400/5 text-emerald-200"
    : state === "not-configured"
      ? "border-amber-400/20 bg-amber-400/5 text-amber-200"
      : "border-rose-400/20 bg-rose-400/5 text-rose-200";
  return (
    <span
      title={state !== "online" ? detail : undefined}
      aria-label={state !== "online" && detail ? `${label}: ${detail}` : label}
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium ${colors}`}
    >
        <span className={`size-1.5 rounded-full ${state === "online" ? "bg-emerald-400" : state === "not-configured" ? "bg-amber-400" : "bg-rose-400"}`} />
        {label}
    </span>
  );
}

function KubernetesBadge({ status }: { status: KubernetesStatus }) {
  const styles: Record<KubernetesStatus, string> = {
    Ready: "border-emerald-400/20 bg-emerald-400/5 text-emerald-200",
    "Não Ready": "border-amber-400/20 bg-amber-400/5 text-amber-200",
    "Não ingressado": "border-amber-400/20 bg-amber-400/5 text-amber-200",
    "Não instalado": "border-slate-700/80 bg-slate-800/40 text-slate-400",
    desconhecido: "border-slate-700/80 bg-slate-800/40 text-slate-500",
  };
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] ${styles[status]}`}>
      {status === "Ready" ? <Check size={12} /> : <CircleHelp size={12} />}
      {status}
    </span>
  );
}

function formatApiError(body: ApiError): string {
  if (!body.error) return body.message ?? "Não foi possível completar a operação.";
  return body.recovery ? `${body.error} ${body.recovery}` : body.error;
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-xs font-medium text-slate-300">{label}</span>
      {children}
      {hint && <span className="mt-1.5 block text-[11px] text-slate-500">{hint}</span>}
    </label>
  );
}

function Modal({
  title,
  description,
  onClose,
  children,
}: {
  title: string;
  description: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-slate-950/75 p-4 backdrop-blur-sm" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section role="dialog" aria-modal="true" aria-labelledby="modal-title" className="my-auto w-full max-w-lg rounded-2xl border border-slate-700/80 bg-slate-900 p-5 shadow-2xl shadow-black/50 sm:p-6">
        <div className="mb-5 flex items-start justify-between gap-4">
          <div>
            <h2 id="modal-title" className="text-lg font-semibold text-slate-100">{title}</h2>
            <p className="mt-1 text-xs leading-relaxed text-slate-400">{description}</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Fechar" className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-800 hover:text-slate-200"><X size={17} /></button>
        </div>
        {children}
      </section>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
