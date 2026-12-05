# AGENTS.md — guia para agentes que trabalham neste repositório

Este arquivo existe para **não precisar reexplicar o projeto a cada sessão**. Leia antes de codar;
em caso de conflito, ele vence a conversa informal.

## 1. O que é o projeto

Gerenciador local (SPA React + API Bun + SQLite em Docker) que:

1. cadastra VPS por hostname e acessa por SSH com chave própria do app;
2. descobre o sistema (somente leitura) e prepara K3s, UFW e o DNS autoritativo;
3. opera o DNS autoritativo (BIND9) nos hosts `ns1.hoda5.com` e `ns2.hoda5.com`, com DNSSEC e
   transferência autenticada por TSIG;
4. publica os projetos `net.teintinu.com` (este gerenciador) e `auth.hoda5.com` (Keycloak) com
   Ingress + certificado Let's Encrypt, de forma automática;
5. guarda o inventário, zonas, estado de serviço e evidências em SQLite, com backup criptografado.

Idioma: **todo texto de interface, erros e documentação em português do Brasil**. Código e nomes de
variáveis em inglês.

## 2. Regras de produto (inegociáveis)

0. **Nada roda sozinho.** Deploy e verificação de projeto acontecem **somente** quando o usuário clica
   em **Preparar projeto** (a UI dispara `POST /api/publications/converge` com o `projectId`). O app
   publicado roda com `KUBE_NODE_MANAGER_DISABLE_SCHEDULERS=1`; merge na branch `production` não
   publica nada por si só.
0.1 **Git e deploy só sob pedido explícito.** O agente não executa `stage`, `commit`, `push`, `pull`,
   `branch`, `merge`, `rebase` nem `tag`, e não publica/deploya nada (cluster, DNS, certificado,
   imagem) sem o usuário pedir naquele momento. Terminar uma tarefa não autoriza commit nem deploy.

1. **Instrução mora no app, não no chat.** Toda orientação e validação aparece na interface, com
   valores prontos para copiar. Se falta um caminho no app, é lacuna de produto — implemente ou
   exponha na UI; não peça ao usuário para executar comandos manuais no servidor.
2. **Automatize o máximo.** Toda tarefa técnica deve ser executada pelo app: zonas, BIND9, DNSSEC,
   replicação, firewall de porta 53, registros dos projetos, cert-manager, Ingress, deploy,
   certificado e verificação de HTTPS.
3. **Contrato obrigatório de cada passo: verificar → executar → verificar → marcar.** Nesta ordem,
   sempre:
   1. **verificar** se o passo já está feito (leitura do estado real, nunca suposição);
   2. se **não** estiver, **fazer** — ou, em passo manual, **pedir** com instruções claras na tela
      (passo a passo + valores copiáveis);
   3. **verificar de novo** e **só então marcar como concluído**; se a verificação final falhar, o
      passo continua não validado, com o motivo visível, e a automação repete.
   Implementação de referência: `src/step.ts` (`runVerifiedStep`). Etapas de deploy usam o helper;
   convergidores de DNS/publicação aplicam o mesmo ciclo manualmente. Nunca marcar concluído por
   suposição, timeout ou mensagem de sucesso do script.
4. **Manual só quando inevitável** (hoje: registrador) — e sempre **dividido em etapas pequenas**:
   glue dos nameservers, nameservers do domínio e DS/DNSSEC são passos separados, cada um com
   instrução curta, apenas os seus valores copiáveis e verificação automática própria (glue é
   conferido no servidor do TLD; DS é comparado com a chave atual do primário). Nunca agrupar tudo
   num "passo de delegação" monolítico. Nesse caso: instruções
   completas, dados copiáveis (NS, IPv4 observados, DS) e verificação automática do resultado. O
   usuário nunca precisa responder "já fiz".
5. **Sem dependência circular.** O DNS autoritativo é configurado na preparação de cada nó (quando o
   nó tem flag NS1/NS2), nunca condicionado ao projeto `net`. `net` e `auth` dependem do DNS, e não o
   contrário. A preparação de **nós** não pode, em nenhuma hipótese, consultar prontidão de projeto:
   o endpoint do cluster (`k8s.hoda5.com`) é infraestrutura, publicado automaticamente em
   `src/cluster-endpoint.ts`, com fallback para o hostname do control plane enquanto a delegação do
   domínio não existe.
6. **Ordem na UI:** tabela de nós primeiro, projetos depois, com texto explícito de que os projetos
   são preparados após os nós.
7. **Estados visíveis:** cada passo mostra somente **Validado**, **Em execução** ou **Como
   resolver** (com instruções concretas e valores copiáveis). Nunca rotular "Automático", "Manual",
   "Pendente" ou "Bloqueado" como estado — o usuário quer saber se está validado e, se não estiver,
   como resolver. O campo de dados é `resolution` (`src/project-readiness.ts`); `manualInstructions`
   e `manualData` são o conteúdo do "Como resolver" dos passos manuais.
8. **Passos simples.** Fluxo linear por projeto (5–6 passos). Não criar sub-passos técnicos
   paralelos, painéis duplicados ou botões para o que é automático. Nada de perguntas
   desnecessárias ao usuário.
9. **Segurança:** nunca aceitar host key desconhecida sem confirmação de fingerprint; nunca exibir
   chave privada, token de join, senha ou segredo TSIG; scripts remotos montados apenas com valores
   validados e `shellQuote`; segredos somente em `dns_secrets` (SQLite) e no backup criptografado.
10. **Deploy nunca deixa o serviço offline.** Todo projeto publicado expõe `/health` (liveness) e
    `/ready` (readiness), sem login. Deployments usam `RollingUpdate` com `maxUnavailable: 0` e
    `maxSurge: 1` (nunca `Recreate`): o pod novo só entra no Service depois de `/ready` = 200 e o
    antigo continua atendendo até lá. O contrato do catálogo é fixo em `/health`; `/ready` é o
    caminho de readiness. A revisão do manifesto vai na anotação
    `kube-node-manager.io/deploy-spec` — mudar o manifesto obriga a reaplicar o deployment.

## 3. Arquitetura (mapa rápido)

| Arquivo | Responsabilidade |
|---|---|
| `index.ts` | bootstrap: inventory, servidor, schedulers (firewall DNS, BIND9, DNS dos projetos, publicação) |
| `src/server.ts` | servidor Bun + assets; bind padrão em loopback |
| `src/api.ts` | todas as rotas HTTP, operações assíncronas e agregação de prontidão |
| `src/inventory.ts` | SQLite: nós, projetos, zonas, evidências, segredos, settings |
| `src/node.ts` | validação de hostname/usuário/porta e tipos de nó |
| `src/ssh.ts` | identidade Ed25519 do app, known_hosts, fingerprint |
| `src/remote.ts` | runner SSH único (stdin, timeouts, keepalive, saída limitada) |
| `src/status.ts` | status SSH e Kubernetes por nó |
| `src/discovery.ts` | diagnóstico somente leitura + IPv4 público via peer |
| `src/provision.ts` | preparação K3s (control plane/worker) + UFW |
| `src/dns-zones.ts` | parser/validador/editor de zonas BIND (registros, serial, render) |
| `src/dns-bootstrap.ts` | criação automática das zonas base |
| `src/dns-service.ts` | BIND9: configuração, DNSSEC, DS, verificação, inspeção read-only |
| `src/dns-service-runner.ts` | convergência automática do BIND9 (2 min) com retry/backoff |
| `src/firewall-check.ts` | teste SOA UDP/TCP 53 entre nameservers |
| `src/project-dns.ts` | registro do projeto a partir do Ingress, publicação com rollback |
| `src/cluster-workloads.ts` | inventário read-only do cluster (deployments, ingresses, cert-manager) |
| `src/infrastructure.ts` | leitura read-only de CPU/memória/disco/processos por VPS + consumo por pod, com achados de otimização |
| `src/health.ts` | sondas `/health` e `/ready` do gerenciador (sem login, `no-store`) |
| `src/project-deploy.ts` | cert-manager, issuer, Ingress, Keycloak/Postgres, gerenciador, import de imagem |
| `src/publication-runner.ts` | automação ponta a ponta dos projetos (valida, aplica, confirma) |
| `src/projects.ts` | modelo e validação do projeto (hostname, Git, branch, porta, auth, zona) |
| `src/project-catalog.ts` | adicionar/alterar/remover projeto (auth e net são somente leitura) |
| `src/project-backup.ts` | backup criptografado por projeto antes da remoção |
| `src/project-readiness.ts` | passos lineares por projeto (auto/manual) para a UI |
| `src/backup.ts` | backup/restauração criptografada (AES-256-GCM + scrypt) |
| `web/main.tsx` | SPA única (nós, projetos, wizards, backup) |

## 4. Invariantes técnicas (aprendidas na prática)

- Zonas ficam em **`/var/lib/bind`** (AppArmor do Ubuntu bloqueia escrita em `/etc/bind`); dono
  `bind:bind` e diretório `0775`. Nunca hardcode esse caminho: use `dnsZoneDirectory` de
  `src/dns-service.ts` em qualquer script que grave zona (instalação **e** publicação). Já houve bug
  de publicador gravando em `/etc/bind/zones` enquanto o BIND lia `/var/lib/bind`.
- Endpoint do cluster: `src/cluster-endpoint.ts` cria/atualiza `k8s.hoda5.com` na zona `hoda5.com`
  junto com a preparação dos nós; se o hostname ainda não resolver publicamente para o control
  plane, o ingresso usa o hostname do control plane (presente no SAN) e o endpoint público continua
  convergindo sozinho.
- `dnssec-policy default` exige `inline-signing yes`.
- **O serial do SOA nunca pode regredir**: antes de gravar, ler o serial em uso no primário
  (`readZoneSerials`) e usar `max(local, remoto) + 1`. Rollback também usa serial novo.
- BIND 9.16+ obrigatório; validar versão antes de escrever configuração.
- UFW: abrir TCP/53 e UDP/53; restringir transferência ao peer. Nunca desativar firewalld.
- Imagem do gerenciador: o app local constrói `kube-node-manager:runtime` com o código atual ao preparar o
  projeto `net` (CLI Docker + buildx, socket do host e contexto em `/workspace`), **sempre para a
  arquitetura do control plane** (`uname -m` → `docker build --platform`, com `--provenance=false`) e
  salva com `docker save --platform` (sem isso, o save multi-plataforma gera índice com blobs ausentes e
  o `ctr` responde "unrecognized image format"; no cluster, a falta de `--platform` no build gera "no
  match for platform"). O tar é compactado e validado com `tar -tzf` antes do envio, importado por
  streaming SSH no containerd (`k3s ctr images import -`, com conexão SSH dedicada: o canal multiplexado
  limita o upload em ~3x) e o deployment é reiniciado. Se o ID da imagem for igual ao da última
  importação bem-sucedida (setting `manager-image-imported-id`), o envio é pulado. No app publicado no
  cluster não há Docker/código-fonte, então ele reaproveita a imagem já importada. Em Linux, `DOCKER_GID`
  no `.env` libera o grupo do socket (`group_add` no compose);
  o nome canônico aparece como `docker.io/library/<tag>` — compare por substring.
- O gerenciador publicado precisa de `KUBE_NODE_MANAGER_ALLOWED_HOSTS` com o hostname público.
- **Contrato de deploy**: todo deploy exige repositório GitHub e pelo menos uma URL pública; os
  valores viram as anotações `kube-node-manager.io/repository` e `kube-node-manager.io/urls`
  (a primeira URL é a principal, extras separadas por `;`) no pod template. Sem isso o deploy é
  recusado (`DEPLOY_METADATA_MISSING`) antes de tocar no cluster. A página de infraestrutura agrupa
  o consumo pelo repositório e exibe a URL principal com link para o site e para o repositório.
- Certificado usa HTTP-01 pelo Traefik; depende de o hostname já resolver para o cluster.
- Projeto novo com delegação nossa: **o Ingress é criado primeiro e o registro A nasce do Ingress**
  (`reconcileProjectDns` com o target `net`/`auth`). Exigir que o hostname já resolva antes de criar o
  Ingress gera impasse — só `net.teintinu.com` tinha registro pré-criado no bootstrap, e
  `auth.hoda5.com` ficava eternamente em "Aguardando o registrador". O `convergePublications` implanta,
  reconcilia o DNS e só então confere certificado/HTTPS.
- Autenticação do gerenciador publicado: OIDC (authorization code + PKCE) com o client
  `net-teintinu-manager`, sessão em cookie HMAC `HttpOnly/Secure/SameSite=Lax` e lista de e-mails
  permitidos. O app local em loopback continua sem login; a autenticação só liga quando as variáveis
  `KUBE_NODE_MANAGER_OIDC_*` existem no deployment. A verificação é externa: `GET /api/projects` sem
  sessão precisa responder 401.
- Depois da migração do inventário para o PVC do manager publicado, o app local roda com
  `KUBE_NODE_MANAGER_DISABLE_SCHEDULERS=1` (console/build) e o publicado executa os schedulers. Nunca
  manter os dois com schedulers ativos; o wizard local ainda pode convergir sob demanda.
- Automação do Keycloak usa a conta de serviço `knm-automation` (client credentials, roles
  `manage-realm`, `manage-clients`, `manage-users`, `view-users`), criada antes de o MFA ser exigido
  para o usuário humano. Nunca condicionar a automação ao login interativo do admin.
- Endurecimento do realm: cadastro público desativado, brute force, política de senha e
  `CONFIGURE_TOTP` para a conta autorizada. SMTP é etapa manual verificada automaticamente (senha de
  app do Gmail fornecida pelo usuário).
- Keycloak precisa de `limits.memory: 2Gi` (com `JAVA_OPTS_APPEND=-XX:MaxRAMPercentage=60`): 1Gi é
  OOMKilled no startup e o pod entra em CrashLoopBackOff.
- Papel de control plane pode estar errado no inventário: `detectAndFixControlPlane` confere
  `systemctl is-active k3s` em cada nó e corrige quando existe apenas um servidor real. Ele roda
  **antes** de calcular status e prontidão (cache de 45 s), porque diagnosticar "nó não Ready" com o
  papel errado produz mensagem enganosa e parece bloqueio de projeto.
- Agente K3s já instalado com URL de ingresso errada (ex.: `k8s.hoda5.com` ainda sem delegação) não
  é reinstalado: `repairAgentJoinUrl` reescreve `K3S_URL`/`K3S_TOKEN` no
  `/etc/systemd/system/k3s-agent.service.env`, reinicia e valida Ready. Sempre leia a URL atual
  antes e mostre a comparação na etapa; normalise aspas simples/duplas do arquivo de ambiente.
- Operações ficam persistidas (`operations-history` em `app_settings`); no boot, qualquer operação
  `running` vira `OPERATION_INTERRUPTED`. A UI nunca pode tratar operação ausente como erro terminal:
  ela reavalia o estado e recomeça a preparação.
- Operações assíncronas têm limite de tempo para nunca travar o scheduler; progresso é persistido.
- SSH: todas as conexões usam multiplexação (`sshMultiplexingArguments`) e o runner tem semáforo
  (máx. 4 sessões) + retry automático **apenas** quando a falha é de conexão (comando não executou).
  Timeout de comando não é repetido às cegas: o convergidor verifica o estado real antes.
- Falha de conexão SSH de um nó é diagnosticada automaticamente a partir de outro nó (porta 22) e o
  resultado entra no detalhe exibido na tabela — nunca só "conexão expirou".
- Zero downtime: `net` serve `/health` e `/ready` nativamente; `auth` leva `/health` à porta de
  management 9000 do Keycloak e reescreve `/ready` para `/health/ready` com middleware Traefik
  `replacePathRegex`. `KC_METRICS_ENABLED=true` faz `/health/ready` checar o Postgres. A verificação
  final (`verifyProjectDeployment`) só considera publicado com `/health` e `/ready` em 200.
  A prontidão só considera um Deployment validado quando `updatedReplicas` e `availableReplicas`
  alcançam o desejado: um pod antigo Ready não pode mascarar um rolling update incompleto.
  O manager e o Keycloak compartilham o SQLite/PVC por poucos segundos no rolling update; o
  inventário usa `PRAGMA busy_timeout` (sem WAL, porque o backup lê o arquivo diretamente).

## 5. Fluxo de trabalho

- Instalar dependências: `bun install`.
- Verificar: `bun test` (suíte obrigatória) e `bun run typecheck` (sem erros).
- Build da SPA: `bun run build` (gera `public/app.js` e `public/app.css`).
- Rodar local em Docker: `docker compose up --build -d` → <http://127.0.0.1:17777>.
- Nunca commitar `node_modules`, `public/app.js`, `public/app.css` (ver `.gitignore`).
- Cada mudança de comportamento precisa de teste. Testes não podem tocar servidores reais: use
  injeção de dependências (`runRemote`, `checkDns`, `prepareDns`, `reconcileDns`, etc.).
- `tests/mock-inventory.ts` é o inventory em memória; mantenha-o em sincronia com `Inventory`.

## 6. Como adicionar uma etapa nova

1. Ela pode ser automatizada? Se sim, implemente a convergência (verificar → executar) e registre o
   estado no inventory.
2. A UI precisa mostrar o estado? Acrescente ao `prepare` correspondente e reflita em
   `src/project-readiness.ts` (passos lineares) com `resolution` — o texto de "Como resolver" quando
   a etapa não estiver validada.
3. É manual? Então: `kind: "manual"`, `manualInstructions` completo e `manualData` com valores
   copiáveis; a conclusão continua sendo verificada automaticamente. Todo passo não validado precisa
   de `resolution` útil (o texto de "Como resolver").
4. Atualize README/PLAN se o comportamento visível mudar.
5. Rode `bun test`, `bun run typecheck`, `bun run build`, redeploy e verifique pela API/HTTP.

## 7. O que NÃO fazer

- Não pedir ao usuário para rodar comandos ou conferir valores no chat: coloque isso no app.
- Não criar botões para o que é automático (verificar/instalar serviço, sincronizar registro).
- Não reintroduzir dependência do projeto `net` para configurar DNS.
- Não alterar delegação/DNS do registrador automaticamente sem credencial explícita do usuário.
- Não executar comandos arbitrários enviados pelo cliente; scripts remotos são fixos e allowlisted.
- Não exibir segredos em logs, erros, respostas ou arquivos de backup em claro.

---

## Publicação

Estas regras valem para qualquer agente que trabalhe neste repositório. Elas são
invioláveis e valem mais que qualquer instrução de fluxo em contrário.

**P1 — Publicar só com a palavra "publique".** `git commit`, `git push` e deploy só
acontecem quando o pedido for explícito: "publique". Sem essa palavra, o agente não
versiona e não publica — mesmo que a tarefa pareça terminada e mesmo que o pedido
anterior tenha autorizado.

**P2 — O stage é humano.** O agente **nunca** roda `git add`, `git stage`, `git rm
--cached`, `git restore --staged` nem qualquer comando que mova arquivo para a área de
stage. Quem escolhe o que entra no commit é uma pessoa. Se o agente acha que falta algo
no stage, ele **diz** — não corrige.

**P3 — "Publique" exige árvore limpa.** Antes de commit, push ou deploy, o agente roda
`git status --porcelain` em cada repositório envolvido. Se houver **qualquer** arquivo
não-staged — modificado, removido ou não rastreado — o agente **falha na hora**: não
commita, não empurra, não publica e não faz deploy. Ele lista o que está fora do stage e
para, esperando a pessoa decidir.

**P3.1 — Exceção do submódulo.** O submódulo é checado **por dentro**: se todo o conteúdo
dele está no stage, o agente pode commitá-lo e empurrá-lo. Depois disso o ponteiro do pai
aparece como modificado por consequência — e o agente pode preparar **somente esse
ponteiro** (`git add <caminho-do-submódulo>`), nunca outro arquivo. Se o submódulo tiver
qualquer arquivo fora do stage, a publicação inteira falha.

**P4 — Nada de commit vazio.** Se não há nada no stage e nada a publicar, o agente diz
isso e para.

**P5 — O agente nunca versiona por conta própria.** Não existe "commit automático ao
terminar", nem commit de conveniência, nem push de backup, nem deploy "só para conferir".
Versionar e publicar são atos do autor.

> Falhar em P3 é o comportamento **correto**, não um erro a contornar. Publicar com
> arquivo fora do stage significa publicar algo que ninguém revisou.
