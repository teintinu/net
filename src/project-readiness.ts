import type { ManagedNode } from "./node.ts";
import type { NodeStatus } from "./status.ts";
import type { ManagedProject } from "./projects.ts";
import type { DnsFirewallCheck } from "./firewall-check.ts";
import type { NameserverGlueConfirmation } from "./inventory.ts";
import {
  managedDnsZones,
  managedNameservers,
  type DnsZoneFile,
  type ManagedDnsZoneName,
} from "./dns-zones.ts";
import type { DnsDelegation, DnsServiceCheck, DnsServiceStatus } from "./dns-service.ts";
import type { ProjectDnsStatus } from "./project-dns.ts";
import type { DnsHealth, ProjectPublication } from "./publication-runner.ts";
import type { KeycloakSecurityStatus } from "./keycloak.ts";

/**
 * Uma etapa da preparação. Toda etapa é verificada automaticamente e, quando é
 * automática, o app executa o que falta antes de marcar como concluída.
 */
export type PreparationStepKind = "auto" | "manual" | "info";

export interface PreparationStep {
  id: string;
  title: string;
  /** Explicação curta do que já está feito ou do que falta. */
  detail: string;
  state: "validated" | "pending" | "blocked";
  kind: PreparationStepKind;
  /** Passos exatos quando a etapa é manual (ex.: registrador). */
  manualInstructions?: string;
  /** Valores prontos para copiar (ex.: NS e DS do registrador). */
  manualData?: Array<{ label: string; value: string }>;
  /** Como resolver enquanto a etapa não está validada (ação do app ou passo manual). */
  resolution: string;
}

export interface ProjectReadiness {
  project: ManagedProject;
  ready: boolean;
  steps: PreparationStep[];
}

export interface ReadinessInputs {
  statuses: Map<string, NodeStatus>;
  projects: ManagedProject[];
  firewallChecks?: DnsFirewallCheck[];
  glueConfirmations?: NameserverGlueConfirmation[];
  zoneFiles?: DnsZoneFile[];
  dnsServiceStatuses?: DnsServiceStatus[];
  dnsServiceChecks?: DnsServiceCheck[];
  delegations?: DnsDelegation[];
  lastBackupAt?: string | null;
  projectDnsStatus?: ProjectDnsStatus | null;
  dnsHealth?: DnsHealth | null;
  publications?: ProjectPublication[];
  keycloakSecurity?: KeycloakSecurityStatus | null;
}

export const projectDnsZone: Record<string, ManagedDnsZoneName> = {
  net: "teintinu.com",
  auth: "hoda5.com",
};

const maximumCheckAgeMs = 24 * 60 * 60 * 1000;

export function assessProjectReadiness(
  project: ManagedProject,
  nodes: ManagedNode[],
  inputs: ReadinessInputs,
): ProjectReadiness {
  const zone = projectDnsZone[project.id];
  const steps = zone
    ? buildDnsProjectSteps(project, zone, nodes, inputs)
    : buildGenericSteps(project, nodes, inputs);
  return {
    project,
    ready: steps.every((step) => step.state === "validated"),
    steps,
  };
}

/* ------------------------------------------------------------------------- */
/* Projetos com zona DNS própria (net e auth)                                  */
/* ------------------------------------------------------------------------- */

function buildDnsProjectSteps(
  project: ManagedProject,
  zone: ManagedDnsZoneName,
  nodes: ManagedNode[],
  inputs: ReadinessInputs,
): PreparationStep[] {
  const statuses = inputs.statuses;
  const zones = inputs.zoneFiles ?? [];
  const services = inputs.dnsServiceStatuses ?? [];
  const checks = inputs.dnsServiceChecks ?? [];
  const firewallChecks = inputs.firewallChecks ?? [];
  const glueConfirmations = inputs.glueConfirmations ?? [];
  const health = inputs.dnsHealth ?? null;
  const zoneHealth = health?.zones.find((candidate) => candidate.zone === zone) ?? null;
  const publication = (inputs.publications ?? []).find((candidate) => candidate.projectId === project.id) ?? null;
  const controlPlane = nodes.find((node) => node.role === "control-plane");
  const ns1 = nodes.find((node) => node.dnsRole === "ns1");
  const ns2 = nodes.find((node) => node.dnsRole === "ns2");
  const now = Date.now();
  const recentFirewall = firewallChecks.filter((check) => isRecent(check.checkedAt, now));

  const clusterReady = Boolean(controlPlane) && statuses.get(controlPlane!.host)?.kubernetes === "Ready";
  const nsAssigned = Boolean(ns1 && ns2 && ns1.host !== ns2.host);
  const nodesReady = clusterReady && nsAssigned;

  const ns1Service = ns1 ? services.find((service) => service.host === ns1.host) : undefined;
  const ns2Service = ns2 ? services.find((service) => service.host === ns2.host) : undefined;
  const ns1Check = ns1 ? checks.find((check) => check.host === ns1.host) : undefined;
  const ns2Check = ns2 ? checks.find((check) => check.host === ns2.host) : undefined;
  const serviceReady = (service: DnsServiceStatus | undefined, check: DnsServiceCheck | undefined): boolean =>
    service?.status === "prepared" ||
    Boolean(check?.installed && check.serviceActive && check.managedConfig && check.zonesAnswered.length >= 2);
  const bothZonesPresent = managedDnsZones.every((candidate) => zones.some((file) => file.zone === candidate));
  const authoritativeReady = nodesReady && bothZonesPresent &&
    serviceReady(ns1Service, ns1Check) &&
    serviceReady(ns2Service, ns2Check) &&
    Boolean(ns1Check?.dnssecSigned ?? ns1Service?.dnssec.signed);

  const replicationReady = Boolean(zoneHealth?.serialsInSync) ||
    Boolean(ns1 && ns2 &&
      recentFirewall.some((check) => check.sourceHost === ns1.host && check.targetHost === ns2.host && check.validated) &&
      recentFirewall.some((check) => check.sourceHost === ns2.host && check.targetHost === ns1.host && check.validated));


  const observedAddresses = [
    ns1?.systemInfo?.publicIpv4 ? `${managedNameservers[0]}=${ns1.systemInfo.publicIpv4}` : null,
    ns2?.systemInfo?.publicIpv4 ? `${managedNameservers[1]}=${ns2.systemInfo.publicIpv4}` : null,
  ].filter((item): item is string => item !== null).join(", ");
  // Histórico antigo pode não ter o campo de glue: trata como "desconhecido".
  const registryGlue = health?.registryGlue ?? [];
  const glueFor = (host: string): string[] =>
    registryGlue.find((item) => item.host === host)?.addresses ?? [];
  const glueReady = Boolean(
    ns1 && ns2 &&
    glueFor(managedNameservers[0]!).includes(ns1.systemInfo?.publicIpv4 ?? "") &&
    glueFor(managedNameservers[1]!).includes(ns2.systemInfo?.publicIpv4 ?? ""),
  );
  const managerAuth = publication?.checks.find((check) => check.id === "manager-auth") ?? null;
  const keycloak = inputs.keycloakSecurity ?? null;
  const keycloakSecurityReady = Boolean(
    keycloak &&
    !keycloak.registrationAllowed &&
    keycloak.bruteForceProtected &&
    keycloak.passwordPolicy &&
    keycloak.mfaRequired,
  );
  const keycloakSmtpReady = Boolean(keycloak?.smtpConfigured);
  const dsReady = Boolean(
    ns1Service?.dsRecords.length &&
    zoneHealth?.publicDs.some((publicRecord) =>
      ns1Service!.dsRecords.some((record) =>
        record.zone === zone &&
        record.keyTag === publicRecord.keyTag &&
        record.digest.toUpperCase() === publicRecord.digest,
      ),
    ),
  ) || Boolean(
    ns1Check?.dsRecords.length &&
    zoneHealth?.publicDs.some((publicRecord) =>
      ns1Check!.dsRecords.some((record) =>
        record.zone === zone &&
        record.keyTag === publicRecord.keyTag &&
        record.digest.toUpperCase() === publicRecord.digest,
      ),
    ),
  );
  const nameserversReady = Boolean(zoneHealth?.delegatedToUs);
  const delegationReady = nameserversReady && dsReady;

  const recordReady = project.id === "net" ? inputs.projectDnsStatus?.state === "in-sync" : authoritativeReady;
  const published = publication?.state === "published" &&
    Boolean(publication.httpsStatus && publication.httpsStatus !== "000");
  const healthCheck = publication?.checks.find((check) => check.id === "health") ?? null;
  const readyCheck = publication?.checks.find((check) => check.id === "ready") ?? null;
  const probesReady = Boolean(healthCheck?.ok && readyCheck?.ok);

  const dsValues = [...(ns1Service?.dsRecords ?? []), ...(ns1Check?.dsRecords ?? [])]
    .filter((record) => record.zone === zone)
    .filter((record, index, all) => all.findIndex((candidate) => candidate.keyTag === record.keyTag) === index)
    .map((record) => `${record.zone}. IN DS ${record.keyTag} ${record.algorithm} ${record.digestType} ${record.digest}`);

  return [
    {
      id: "nodes-ready",
      title: "Nós preparados (SSH, Kubernetes e papéis NS1/NS2)",
      state: nodesReady ? "validated" : "blocked",
      kind: "auto",
      detail: nodesReady
        ? `Control plane ${controlPlane!.host} está Ready; os nameservers são ${ns1!.host} (NS1) e ${ns2!.host} (NS2).`
        : [
          controlPlane
            ? clusterReady
              ? null
              : `O nó marcado como control plane (${controlPlane.host}) ainda não respondeu Ready. O app confere qual nó executa o serviço k3s e corrige o papel automaticamente; depois revalida esta etapa.`
            : "Nenhum control plane cadastrado.",
          nsAssigned
            ? null
            : "Atribua as flags NS1 e NS2 a dois VPS diferentes na tabela de nós (prepare cada nó primeiro).",
        ].filter((item): item is string => item !== null).join(" "),
      resolution: "Prepare os nós na tabela acima (SSH e K3s) e atribua as flags NS1/NS2 a dois VPS diferentes. Cada nameserver já configura o próprio BIND9 durante a preparação do nó.",
    },
    {
      id: "authoritative-dns",
      title: "DNS autoritativo nos dois nameservers (zonas, BIND9 e DNSSEC)",
      state: authoritativeReady ? "validated" : nodesReady ? "pending" : "blocked",
      kind: "auto",
      detail: authoritativeReady
        ? `BIND9 ativo em ${ns1!.host} e ${ns2!.host}, servindo ${managedDnsZones.join(" e ")} com DNSSEC assinado.`
        : "O app cria as zonas base se faltarem, instala e configura o BIND9 nos dois nameservers e assina as zonas.",
      resolution: "Nada a fazer: o app cria as zonas, instala o BIND9 e assina as zonas sozinho. Se ficar parado por mais de 5 minutos, abra o nó com flag NS1/NS2 e confira o estado SSH na tabela de nós.",
    },
    {
      id: "dns-replication",
      title: "Replicação e firewall entre ns1 e ns2",
      state: replicationReady ? "validated" : authoritativeReady ? "pending" : "blocked",
      kind: "auto",
      detail: replicationReady
        ? zoneHealth?.serialsInSync
          ? `Primário e secundário respondem com o mesmo serial (${zoneHealth.soaSerialPrimary}).`
          : "Os testes de firewall DNS responderam nos dois sentidos."
        : "O app testa UDP/53 e TCP/53 nos dois sentidos e confirma que o secundário replica o serial do primário.",
      resolution: "Nada a fazer: o app testa UDP/53 e TCP/53 nos dois sentidos e aguarda a transferência. Se persistir, confira no nó NS2 se o serviço `named` está ativo.",
    },
    ...(project.id === "net"
      ? [{
        id: "project-record",
        title: "Registro net.teintinu.com publicado na zona",
        state: (recordReady ? "validated" : authoritativeReady ? "pending" : "blocked") as PreparationStep["state"],
        kind: "auto" as const,
        detail: recordReady
          ? `net.teintinu.com aponta para ${(inputs.projectDnsStatus?.publishedAddresses ?? []).join(", ") || "o Ingress do projeto"}.`
          : "O app publica o registro a partir do endereço anunciado pelo Ingress do projeto, com serial novo e rollback se falhar.",
        resolution: "Clique em Preparar projeto: o app cria o registro assim que o Ingress existir e verifica o resultado na hora.",
      }]
      : []),
    ...(project.id === "auth"
      ? [{
        id: "glue-records",
        title: "Glue dos nameservers no registrador",
        state: (glueReady ? "validated" : authoritativeReady ? "pending" : "blocked") as PreparationStep["state"],
        kind: "manual" as const,
        detail: glueReady
          ? `O registro .com já devolve ${managedNameservers.join(" e ")} com ${observedAddresses || "os IPv4 observados"}.`
          : health
            ? `O registro ainda não devolve endereço para ${managedNameservers.join(" e ")}${
              registryGlue.length > 0 ? ` (encontrado: ${registryGlue.map((item) => `${item.host}=${item.addresses.join("/")}`).join(", ")})` : ""
            }.`
            : "Ainda não foi possível consultar o glue no registro.",
        manualInstructions: [
          `1. No painel da Name.com, abra hoda5.com e procure a área de hostnames/child nameservers (glue).`,
          `2. Cadastre ${managedNameservers[0]} com o IPv4 ${ns1?.systemInfo?.publicIpv4 ?? "observado do NS1"} e ${managedNameservers[1]} com o IPv4 ${ns2?.systemInfo?.publicIpv4 ?? "observado do NS2"}.`,
          "3. Salve e confira a lista de hostnames registrados. O app valida sozinho consultando o registro .com — não é preciso confirmar aqui.",
        ].join("\n"),
        manualData: [
          { label: "Hostname NS1", value: `${managedNameservers[0]} → ${ns1?.systemInfo?.publicIpv4 ?? "IPv4 pendente"}` },
          { label: "Hostname NS2", value: `${managedNameservers[1]} → ${ns2?.systemInfo?.publicIpv4 ?? "IPv4 pendente"}` },
        ],
        resolution: "Cadastre os dois hostnames (glue) no registrador com os IPv4 observados. O app confirma automaticamente consultando o registro .com.",
      }]
      : []),
    {
      id: "delegation-ns",
      title: `Nameservers de ${zone} no registrador`,
      state: (zoneHealth?.delegatedToUs ? "validated" : authoritativeReady ? "pending" : "blocked") as PreparationStep["state"],
      kind: "manual" as const,
      detail: zoneHealth?.delegatedToUs
        ? `A delegação pública de ${zone} aponta apenas para ${zoneHealth.publicNameservers.join(" e ")}.`
        : zoneHealth
          ? `Hoje a delegação pública de ${zone} aponta para ${zoneHealth.publicNameservers.join(", ") || "nenhum nameserver"}.`
          : "Ainda não foi possível verificar a delegação pública.",
      manualInstructions: [
        `1. No painel da Name.com, abra ${zone} e vá em "Nameservers" (delegação do domínio).`,
        `2. Selecione a opção de usar nameservers personalizados e informe ${managedNameservers[0]} e ${managedNameservers[1]}.`,
        "3. Salve. Não é preciso mexer em registros da zona nesta etapa.",
        "4. O app verifica a delegação pública sozinho e conclui a etapa quando as respostas apontarem apenas para os dois nameservers.",
      ].join("\n"),
      manualData: [
        { label: "Nameserver 1", value: managedNameservers[0] },
        { label: "Nameserver 2", value: managedNameservers[1] },
        { label: "NS públicos hoje", value: zoneHealth?.publicNameservers.join(", ") || "não verificado" },
      ],
      resolution: "Troque a delegação no registrador para os dois nameservers indicados. O app confirma automaticamente.",
    },
    {
      id: "dnssec-ds",
      title: `DS de ${zone} publicado no registrador`,
      state: (dsReady ? "validated" : authoritativeReady ? "pending" : "blocked") as PreparationStep["state"],
      kind: "manual" as const,
      detail: dsReady
        ? `O DS público de ${zone} corresponde à chave ${dsValues[0]?.split(" ")[3] ?? "do primário"}.`
        : zoneHealth?.dsPublished
          ? `Existe DS público para ${zone}, mas ele não corresponde à chave atual do primário.`
          : `Ainda não há DS público para ${zone}.`,
      manualInstructions: [
        `1. No painel da Name.com, abra ${zone} e entre em "DNSSEC".`,
        dsValues.length > 0
          ? "2. Publique exatamente o registro DS mostrado abaixo (chave, algoritmo e digest do primário atual)."
          : "2. O DS aparece aqui assim que o BIND9 assinar as zonas; aguarde a etapa de DNS autoritativo concluir.",
        "3. Salve. O app consulta o DS público e conclui a etapa quando ele corresponder à chave atual.",
      ].join("\n"),
      manualData: dsValues.length > 0
        ? dsValues.map((value, index) => ({
          label: dsValues.length > 1 ? `DS ${index + 1} de ${dsValues.length}` : "Registro DS",
          value,
        }))
        : [{ label: "DS", value: "Ainda não disponível: será exibido quando o BIND9 assinar as zonas." }],
      resolution: "Publique o DS exibido no registrador. O app compara o DS público com a chave do primário automaticamente.",
    },
    {
      id: "published",
      title: `${project.hostname} publicado com certificado e HTTPS`,
      state: published ? "validated" : delegationReady ? "pending" : "blocked",
      kind: "auto",
      detail: published
        ? `${project.hostname} responde HTTPS ${publication!.httpsStatus} com certificado do Let's Encrypt.`
        : publication?.detail ?? "O app instala cert-manager/emissor, aplica o Ingress com TLS, implanta a aplicação e confirma o HTTPS automaticamente.",
      resolution: "Nada a fazer: o app emite o certificado, implanta a aplicação e testa o HTTPS. Se ficar pendente, a etapa de delegação acima ainda precisa ser concluída.",
    },
    {
      id: "health-ready",
      title: "Sondas /health e /ready respondendo 200",
      state: probesReady ? "validated" : publication ? "pending" : "blocked",
      kind: "auto",
      detail: probesReady
        ? `/health (liveness) e /ready (readiness) respondem 200 em ${project.hostname}; o Ingress só encaminha tráfego para pods prontos.`
        : healthCheck || readyCheck
          ? `Ainda não confirmado: /health ${healthCheck?.detail ?? "sem resposta"}; /ready ${readyCheck?.detail ?? "sem resposta"}.`
          : "As duas rotas são verificadas depois de cada deploy.",
      resolution: `Todo projeto precisa expor /health e /ready. Nada a fazer no cluster: o app publica as duas rotas, verifica 200 nas duas e mantém a versão antiga no ar até a nova ficar pronta. Se persistir, confira os logs do pod e se a aplicação responde às duas rotas na porta configurada.`,
    },
    ...(project.id === "net"
      ? [{
        id: "manager-auth",
        title: "Login obrigatório no gerenciador (Keycloak)",
        state: (managerAuth?.ok ? "validated" : "pending") as PreparationStep["state"],
        kind: "auto" as const,
        detail: managerAuth?.detail ?? "O app cria o client OIDC no Keycloak, aplica o login no deployment e confere que a API responde 401 sem sessão.",
        resolution: "Nada a fazer: o app configura o client OIDC, aplica as variáveis no deployment e verifica o login obrigatório. Se ficar pendente, confirme que o auth.hoda5.com está publicado.",
      }]
      : []),
    ...(project.id === "auth"
      ? [{
        id: "keycloak-security",
        title: "Segurança do Keycloak (cadastro, MFA e brute force)",
        state: (keycloakSecurityReady ? "validated" : "pending") as PreparationStep["state"],
        kind: "auto" as const,
        detail: keycloakSecurityReady && keycloak
          ? `Cadastro público desativado, proteção contra brute force ativa, política de senha aplicada e MFA exigida na conta autorizada. Nome no autenticador: ${keycloak.displayName ?? "auth.hoda5.com"} (verificado em ${keycloak.checkedAt}).`
          : keycloak
            ? "O app está aplicando o endurecimento do realm master; a verificação é repetida automaticamente."
            : "O app verifica e aplica o endurecimento do Keycloak automaticamente.",
        resolution: "Nada a fazer: o app desativa o cadastro público, ativa proteção contra brute force, aplica política de senha e exige MFA (TOTP) na conta autorizada. Se ficar pendente, confirme que o auth.hoda5.com está publicado.",
      }, {
        id: "keycloak-smtp",
        title: "SMTP do Keycloak (recuperação de senha)",
        state: (keycloakSmtpReady ? "validated" : "pending") as PreparationStep["state"],
        kind: "manual" as const,
        detail: keycloakSmtpReady
          ? "SMTP configurado no realm master."
          : keycloak?.smtpIssues?.length
            ? `SMTP incompleto: ${keycloak.smtpIssues.join("; ")}.`
            : "O Keycloak ainda não tem SMTP: recuperação de senha e verificação de e-mail não funcionam.",
        manualInstructions: [
          "1. Abra https://auth.hoda5.com, entre no console e vá em Realm settings → Email.",
          "2. Aba Template: em From use josefernandotolentino@gmail.com e preencha From display name se quiser.",
          "3. Ainda na aba Template: deixe Reply to, Reply to display name e Envelope from em branco (o Gmail recusa outro remetente).",
          "4. Aba Connection & Authentication: Host smtp.gmail.com, Port 587 e Encryption com Enable StartTLS marcado (deixe Enable SSL desmarcado).",
          "5. Ligue a chave Authentication: os campos Username e Password aparecem embaixo. Use o mesmo e-mail no Username.",
          "6. Em Password use a senha de app do Gmail (16 caracteres, gerada em myaccount.google.com/apppasswords; exige verificação em duas etapas ativa). A senha da conta Google não funciona.",
          "7. Clique em Save. O app relê a configuração do realm e valida esta etapa automaticamente.",
        ].join("\n"),
        manualData: [
          { label: "Servidor", value: "smtp.gmail.com" },
          { label: "Porta", value: "587" },
          { label: "Criptografia", value: "Enable StartTLS (SSL desmarcado)" },
          { label: "From", value: "josefernandotolentino@gmail.com" },
          { label: "Username", value: "josefernandotolentino@gmail.com" },
          { label: "Reply to / Envelope from", value: "deixar em branco" },
          { label: "Senha de app do Gmail", value: "https://myaccount.google.com/apppasswords" },
        ],
        resolution: "Configure o SMTP do Gmail no console do Keycloak com uma senha de app. O app confere o realm e valida a etapa sozinho.",
      }]
      : []),
  ];
}

/* ------------------------------------------------------------------------- */
/* Projetos sem zona DNS própria                                               */
/* ------------------------------------------------------------------------- */

function buildGenericSteps(
  project: ManagedProject,
  nodes: ManagedNode[],
  inputs: ReadinessInputs,
): PreparationStep[] {
  const controlPlane = nodes.find((node) => node.role === "control-plane");
  const clusterReady = Boolean(controlPlane) && inputs.statuses.get(controlPlane!.host)?.kubernetes === "Ready";
  const publication = (inputs.publications ?? []).find((candidate) => candidate.projectId === project.id) ?? null;
  const published = publication?.state === "published" &&
    Boolean(publication.httpsStatus && publication.httpsStatus !== "000");
  const healthCheck = publication?.checks.find((check) => check.id === "health") ?? null;
  const readyCheck = publication?.checks.find((check) => check.id === "ready") ?? null;
  const probesReady = Boolean(healthCheck?.ok && readyCheck?.ok);
  return [
    {
      id: "nodes-ready",
      title: "Nós preparados",
      state: clusterReady ? "validated" : "blocked",
      kind: "auto",
      detail: clusterReady
        ? `Control plane ${controlPlane!.host} está Ready.`
        : "Cadastre e prepare o control plane antes deste projeto.",
      resolution: "Cadastre o primeiro nó na tabela e conclua a preparação dele.",
    },
    {
      id: "published",
      title: `${project.hostname} publicado`,
      state: published ? "validated" : "pending",
      kind: "auto",
      detail: published
        ? `${project.hostname} responde HTTPS ${publication!.httpsStatus}.`
        : "A publicação acontece quando você clica em Preparar projeto, depois dos pré-requisitos de DNS.",
      resolution: "Clique em Preparar projeto: o app publica e verifica na hora. Nada é publicado sozinho, nem por merge na branch.",
    },
    {
      id: "health-ready",
      title: "Sondas /health e /ready respondendo 200",
      state: probesReady ? "validated" : publication ? "pending" : "blocked",
      kind: "auto",
      detail: probesReady
        ? `/health e /ready respondem 200 em ${project.hostname}.`
        : "As duas rotas são verificadas depois de cada deploy.",
      resolution: "O projeto precisa responder /health (liveness) e /ready (readiness). O app publica as rotas e mantém a versão antiga no ar até a nova ficar pronta.",
    },
  ];
}

function hasCurrentGlueConfirmation(
  role: "ns1" | "ns2",
  node: ManagedNode,
  confirmations: NameserverGlueConfirmation[],
): boolean {
  const ipv4 = node.systemInfo?.publicIpv4;
  return Boolean(ipv4 && confirmations.some((confirmation) =>
    confirmation.role === role && confirmation.host === node.host && confirmation.ipv4 === ipv4,
  ));
}

function isRecent(timestamp: string, now: number): boolean {
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) && now >= parsed && now - parsed <= maximumCheckAgeMs;
}
