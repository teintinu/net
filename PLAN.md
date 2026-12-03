# Plano: plataforma de projetos Kubernetes em Bun

## Objetivo

Evoluir o gerenciador Bun/React para uma plataforma de projetos Kubernetes: cadastrar nós, preparar o cluster, implantar aplicações completas com DNS e autenticação próprios, e operar com recuperação segura.

O cenário atual usa dois VPS atribuídos às flags NS1 e NS2. Os hosts e seus endereços podem mudar; cada glue deve acompanhar o IP público fixo/reservado vigente ou ter um mecanismo confiável de atualização. O gerenciador só deverá configurar/usar `https://k8s.hoda5.com:6443` depois que `ns1.hoda5.com` e `ns2.hoda5.com` estiverem preparados, testados entre si e com a delegação DNS validada.

## Contexto e decisões já informadas

- Interface inicial: SPA local em React/TypeScript/Tailwind, servida por Bun e executada em Docker.
- Ambiente local para desenvolvimento: macOS com Bun 1.3.4; o projeto requer Bun 1.3.0 ou mais recente.
- Autenticação SSH: identidade Ed25519 própria do app, gerada no container e persistida no volume Docker; não armazenar senha SSH nem reutilizar chaves privadas do host.
- Contas SSH nos VPS ainda não estão configuradas; preparar conta administrativa dedicada, autenticação por chave SSH e sudo limitado às operações necessárias.
- Conectividade: os VPS se comunicam inicialmente pela internet pública; usar WireGuard autogerenciado, com validação de rotas e firewall. Os endereços públicos podem mudar; validar os endereços atuais e atualizar glue/peers conforme necessário.
- Agendamento: workloads devem preferir workers; o control plane só deve executá-los como último recurso, por exceção explícita.
- Name.com continua como registrador; a delegação de `hoda5.com` e `teintinu.com` para os nameservers próprios será feita manualmente em um wizard com validação.
- Os VPS atualmente atribuídos às flags NS1 e NS2 hospedam `ns1.hoda5.com` e `ns2.hoda5.com`, um nameserver por host. As atribuições podem mudar e o IP do glue deve acompanhar o endereço público fixo/reservado vigente ou ser atualizado por mecanismo confiável. O serviço DNS roda diretamente nos hosts Linux (por exemplo, serviço do sistema), fora dos workloads Kubernetes; não contratar VPS adicional para isso.
- O par DNS será primário-secundário com transferência autenticada, ambos respondendo consultas autoritativas, recursão pública desativada e DNSSEC. A operação DNS deve continuar disponível no host mesmo que o Kubernetes pare.
- A coluna **Flags DNS** do inventário marca um VPS como `NS1` ou `NS2`; cada flag é única e as duas devem estar em hosts diferentes. Isso é independente de control plane/worker e não altera o papel K3s.
- Antes de configurar `k8s.hoda5.com`, validar DNS/firewall dos dois VPS de ponta a ponta: cada VPS consulta o SOA autoritativo de `hoda5.com` no peer por UDP e TCP/53. O teste não altera firewall e seu resultado perde validade após 24 horas.
- O assistente preparará somente registros dos projetos; registros atuais (incluindo e-mail e sites) serão migrados manualmente pelo usuário antes da delegação.
- O módulo de gestão DNS pertence ao `net.teintinu.com`; os servidores autoritativos executam diretamente nos dois hosts Linux e não dependem de Kubernetes.
- O endpoint do cluster será `k8s.hoda5.com:6443`, anunciado no certificado TLS do K3s e acessível somente pela VPN.
- Certificados dos projetos serão emitidos com Let's Encrypt/cert-manager e desafio DNS-01, usando wildcard quando necessário.
- O DNS automatizará e verificará os registros dos projetos, endpoint do cluster e desafios ACME após a delegação validada.
- O catálogo inicial terá somente `auth.hoda5.com` (Keycloak) e `net.teintinu.com` (gerenciador com módulo de gestão DNS), sem implantação automática. O DNS autoritativo será servido por `ns1.hoda5.com` e `ns2.hoda5.com`, fora do cluster e sem projeto Kubernetes separado.
- O catálogo será extensível, com estado, configuração, ciclo de vida e backup separados por projeto.
- Keycloak terá cadastro público desativado, Gmail SMTP com senha de app, MFA obrigatório para administradores e administração do realm da plataforma, não da instância global.
- `net.teintinu.com` será acessível pela Internet somente após login Keycloak e role `net.teintinu:k8s-admin`; o usuário inicial `josefernandotolentino@gmail.com` receberá essa role e a administração do realm.
- A gestão de alterações DNS dentro do `net.teintinu.com` exigirá a role `dns.hoda5.com:dns-admin`; o usuário inicial também receberá essa role.
- A senha de app SMTP será tratada como segredo e nunca incluída em logs.
- Backup de `net` incluirá banco, chave SSH privada e segredos do app em arquivo criptografado com senha definida na exportação. Keycloak e DNS terão backup/restauração próprios.
- O modo local de bootstrap/recuperação continuará disponível para restaurar o gerenciador após recriação completa do cluster.
- O bootstrap local deve permitir preparar/verificar NS1/NS2 antes de Kubernetes e Keycloak; a autenticação web do `net` não pode ser pré-requisito para a recuperação local ou para a primeira configuração autoritativa.
- O hostname DNS é o identificador único do nó, nome anunciado ao Kubernetes e alvo SSH; a tabela mantém usuário SSH em coluna separada e não repete o hostname em uma coluna de conexão.
- A SPA mostra contagem de nós SSH online, não configurados ou offline e o estado Kubernetes separadamente. Kubernetes só sai de “desconhecido” após uma consulta `kubectl` válida, inclusive para workers cujo login SSH individual não está configurado.
- Com a identidade SSH do app disponível, a preparação começa ao abrir o wizard; se ela ainda não existir, começa assim que o usuário a gerar pelo próprio wizard. Depois, avança automaticamente após validar cada etapa, sem botão de continuação entre etapas. Etapas já íntegras são puladas e exibidas como “Validado” em verde. O fluxo só aguarda uma ação manual (como autorizar a chave SSH) ou interrompe por um problema; quando o SSH passa a funcionar, a preparação é retomada automaticamente. Ao concluir, o wizard apresenta o resultado e para.
- Host key ausente no primeiro cadastro: buscar fingerprint e só adicionar a `known_hosts` após confirmação explícita; nunca aceitar host key desconhecida/divergente automaticamente.
- Adicionar o primeiro nó marca-o como control plane; nos seguintes, a função inicial é worker.
- Ao definir um novo control plane, o inventário rebaixa automaticamente o control plane anterior para worker, sem alegar que o cluster remoto foi migrado.
- A opção atual de excluir remove só o cadastro local. Quando a remoção de cluster existir, deve incluir drain do nó e confirmação; não deve destruir VPS nem apagar DNS implicitamente.
- Excluir o control plane com outros nós cadastrados é bloqueado até o usuário definir outro control plane.
- O app é executado em container Docker; `bun start` constrói a imagem e sobe o Docker Compose. O container inclui Bun, OpenSSH, `kubectl` e ferramentas WireGuard; inventário, known_hosts e identidade SSH própria ficam no volume de dados.
- O catálogo de projetos e seu estado são persistidos no SQLite dentro do app.
- K3s é a distribuição implementada para a primeira versão; distribuições/versões Linux e recursos dos VPS ainda precisam ser descobertos e validados para definir a matriz de suporte.
- Itens futuros deste plano permanecem sujeitos à validação das decisões e dos pré-requisitos listados nas fases abaixo.

## Princípios de implementação

0. **Contrato dos passos:** verificar se já está feito → se não estiver, executar (ou pedir com instruções no caso manual) → verificar de novo → marcar como feito. Marcação só após verificação; falha na verificação mantém a etapa aberta e a automação repete.
1. **Estados:** a interface mostra apenas "Validado", "Em execução" ou "Como resolver" por etapa — nunca rótulos de execução ("automático/manual"). E isso com dados copiáveis quando o passo é manual.
2. **Instrução mora no app:** toda orientação, validação e passo manual aparece na interface, com os valores prontos para copiar e verificação automática. Se algo ainda depende de explicação externa, é uma lacuna de produto, não uma tarefa do usuário.

1. **Operação local e explícita:** o app é o orquestrador; não instala um agente residente nos servidores no MVP.
2. **Segurança por padrão:** chave SSH exclusiva do app, chave privada restrita ao volume persistente, host keys novas adicionadas somente após confirmação explícita do fingerprint, menor privilégio, alterações destrutivas precedidas de confirmação e logs sem segredos.
3. **Descoberta antes de mutação:** identificar SO, versão, arquitetura, recursos, privilégios, conectividade e estado de instalação antes de executar mudanças.
4. **Idempotência e recuperação:** etapas repetíveis devem detectar estado existente; falhas devem preservar logs e permitir retomar sem reiniciar todo o processo.
5. **Compatibilidade explícita:** suportar apenas combinações de distribuições e versões validadas; não presumir que comandos de uma distribuição funcionam em outra.
6. **Sem HA fictícia:** mostrar claramente as limitações de um cluster de dois nós e não promover um worker a control plane sem procedimento e confirmação próprios.

## Comparação inicial de distribuições Kubernetes

| Opção | Pontos fortes | Custos/limitações para este cenário |
|---|---|---|
| **k3s** | Leve, instalação e operação simples; boa opção para VPS pequenos e clusters enxutos. | Menos alinhado a uma instalação upstream convencional; validar compatibilidade com os SOs e necessidades específicas. |
| **kubeadm** | Fluxo próximo ao Kubernetes upstream e maior controle sobre componentes. | Exige mais configuração, dependências e manutenção; exige atenção especial à compatibilidade entre distribuições. |
| **MicroK8s** | Add-ons integrados e experiência conveniente, especialmente em ambientes Ubuntu. | Mais opinativo e menos neutro entre distribuições; confirmar suporte às duas distribuições existentes. |
| **RKE2** | Foco em controles operacionais e segurança, com distribuição mantida pela SUSE. | Mais requisitos operacionais/recursos que k3s; a adequação depende dos VPS e das políticas desejadas. |

**Recomendação provisória:** avaliar k3s como primeira opção para o MVP, sem fixá-la antes da descoberta dos sistemas e recursos dos VPS. Se a prioridade de aderência upstream ou controles rígidos prevalecer, comparar kubeadm e RKE2 com os mesmos critérios. MicroK8s só deve avançar se houver suporte adequado às duas distribuições.

## Arquitetura DNS e domínios

Name.com permanece como registrador. O assistente não altera a delegação automaticamente: apresenta glue, NS e DS para configuração manual e valida os nameservers autoritativos, DNSSEC e resolução antes de avançar. `hoda5.com` e `teintinu.com` serão delegados aos nameservers permanentes `ns1.hoda5.com` e `ns2.hoda5.com`. NS1 é o primário e NS2 mantém uma cópia secundária autoritativa sincronizada. Ambos servem as zonas dos dois domínios. O registro `net.teintinu.com` deve existir na zona `teintinu.com` servida pelos nameservers, apontando para o endpoint público que for definido para o gerenciador. Registros atuais de e-mail/sites devem ser migrados manualmente antes da delegação.

Os nameservers autoritativos `ns1.hoda5.com` e `ns2.hoda5.com` rodam diretamente nos VPS atualmente atribuídos às flags NS1 e NS2, cada um em um host Linux e fora do ciclo de vida do Kubernetes. Os mesmos VPS podem participar do K3s; “fora do cluster” descreve o processo DNS, não uma exigência de máquinas dedicadas. O primário-secundário usa transferência autenticada e zonas exportáveis. Como ambos compartilham a infraestrutura dos VPS atribuídos, isso não equivale a redundância contra falha simultânea dos hosts, da conta ou do provedor. O módulo de gestão DNS ficará no projeto `net.teintinu.com`; os serviços web ficam no Kubernetes.

**Ordem obrigatória de implantação:** (1) atribuir as flags NS1/NS2 aos VPS; (2) confirmar os IPs públicos atuais e preparar os serviços DNS no host Linux, restringir recursão e configurar transferência; (3) criar e validar as zonas `hoda5.com` e `teintinu.com` em ambos os servidores, incluindo o registro `net.teintinu.com`; (4) validar, a partir do peer, respostas autoritativas SOA por UDP e TCP/53 nos dois sentidos; (5) configurar DNSSEC e cadastrar glue de `ns1.hoda5.com`/`ns2.hoda5.com` no Name.com; (6) migrar os registros existentes e, só depois de validar externamente zonas, glue e DS, delegar **ambos** `hoda5.com` e `teintinu.com` para os dois nameservers no Name.com; (7) verificar resolução pública de `net.teintinu.com`; só então (8) usar `k8s.hoda5.com` para VPN/API, certificados e aplicações. O app não deve tratar o endpoint Kubernetes como pronto antes da conclusão e validação das etapas DNS.

## Escopo do MVP

### Incluído

- Catálogo SQLite de projetos Kubernetes, inicialmente `auth` e `net`; o módulo de gestão DNS integra `net` e os nameservers não são projetos Kubernetes.
- Wizards explícitos e idempotentes para preparar projeto, validar etapas e aguardar apenas ação manual ou erro.
- Keycloak central e gerenciador `net` protegido por role; o módulo DNS fica no `net`, mas os serviços autoritativos executam no host Linux.
- DNS autoritativo DNSSEC nos hosts Linux atualmente atribuídos a NS1/NS2, fora de Kubernetes, configuração primário-secundário, zonas `hoda5.com` e `teintinu.com` e wizard de delegação manual validada.
- Flags NS1/NS2 exclusivas no inventário e testes de firewall/serviço DNS iniciados de um VPS para o peer, sem alteração automática de regras.
- Registros DNS de projetos e certificados HTTPS via Let's Encrypt/cert-manager DNS-01.
- Exportação/restauração independente para cada projeto; backup externo criptografado de `net`.
- Cadastro, listagem, inspeção, remoção lógica e alteração de função dos nós.
- Descoberta por SSH, com relatório legível do estado e compatibilidade.
- Preflight: SSH, sudo, SO, arquitetura, CPU/RAM/disco, relógio, portas e conectividade.
- Um único control plane inicialmente; um ou mais workers suportados pelo modelo de dados.
- Instalação guiada da distribuição Kubernetes aprovada, configuração do control plane e ingresso/remoção segura de workers.
- Configuração de taint `NoSchedule` no control plane por padrão e visualização de exceções.
- Acompanhamento por etapa, saída de comandos, duração, estado, erros e opção de retomar.
- Gerenciamento de zonas e registros DNS integrado ao serviço autoritativo próprio, separado das rotinas de cluster.
- SPA local para exibir status separado de SSH e Kubernetes, contar nós SSH online/offline e listar erros de SSH.
- Adição de nó por hostname DNS (nome do nó derivado do hostname), usuário e porta SSH; o primeiro nó é marcado automaticamente como control plane.
- Troca de control plane no inventário com rebaixamento automático do papel anterior; sem migração remota implícita.
- Exclusão local de cadastro agora; bloquear exclusão do control plane enquanto houver outros nós. Futura remoção do cluster deve drenar o nó e exigir confirmação.
- Diagnóstico da conectividade e configuração autogerenciada de WireGuard.
- Logs locais e estado local do inventário/execuções, com backup e proteção dos dados.
- Confirmações para operações de risco, exportação de diagnóstico com segredos redigidos e ajuda/documentação em português.

### Fora do MVP

- Painel remoto/serviço acessível pela internet.
- Alta disponibilidade do control plane, balanceador gerenciado e recuperação automática de desastre.
- Provisionamento de contas/VMs nos provedores de nuvem.
- Gestão genérica de qualquer distribuição Linux sem matriz de suporte testada.
- Execução de comandos arbitrários passados pelo usuário sem validação/confirmacão.
- Desinstalação remota destrutiva automática ou migração de dados sem backup e confirmação.

## Arquitetura proposta

```text
Gerenciador local de bootstrap/recuperação
├── VPS 1 (IPv4 fixo): serviço autoritativo ns1.hoda5.com no host Linux
│   └── nó K3s conforme a função definida no inventário
├── VPS 2 (IPv4 fixo): serviço autoritativo ns2.hoda5.com no host Linux
│   └── nó K3s conforme a função definida no inventário
└── Cluster Kubernetes (VPN; API k8s.hoda5.com somente após DNS validado)
    ├── Projeto net.teintinu.com (gerenciador e módulo de gestão DNS)
    └── Projeto auth.hoda5.com (Keycloak)

ns1.hoda5.com ── transferência de zona autenticada ──> ns2.hoda5.com
  Ambos respondem consultas; os serviços DNS não rodam como workloads Kubernetes.
```

- **SPA:** React + TypeScript + Tailwind, servida pela API local em Bun; a imagem de execução é iniciada via Docker Compose.
- **SSH:** invocar OpenSSH no container em modo não interativo usando a identidade Ed25519 do app e `known_hosts`; nunca retornar a chave privada por API, nem colocar segredos ou comandos sensíveis nos logs.
- No primeiro cadastro, obter host keys com `ssh-keyscan`, mostrar fingerprint e solicitar `CONFIAR`; manter `StrictHostKeyChecking=yes` e nunca substituir chaves divergentes.
- **Estado:** catálogo de projetos, inventário e configurações persistidos em SQLite com migrações e permissões restritas. Segredos usam armazenamento próprio e nunca aparecem em logs; `net` exporta seus dados sensíveis apenas em arquivo de backup criptografado.
- **Execução remota:** operações estruturadas e allowlisted, com validação dos valores interpolados; não habilitar shell arbitrário como atalho.
- **Identidade:** autenticação OIDC pelo Keycloak; role `net.teintinu:k8s-admin` para o gerenciador e `dns.hoda5.com:dns-admin` para mudanças DNS dentro do módulo do `net`. Nenhuma rota anônima pode ler dados ou executar mutações em `net`.
- **Progresso:** cada ação tem estado (`pending`, `running`, `succeeded`, `failed`, `skipped`), timestamps, resumo, saída redigida e instrução de recuperação.
- **DNS:** interface de provedor com operações explícitas de verificar, ativar, desativar e atualizar registro. Estado “desativado” significa parar atualizações; remoção do registro DNS é uma ação distinta que exige confirmação.
- **Bootstrap DNS:** preparar os serviços DNS no host Linux pelo orquestrador local antes do cluster; preservar um caminho local de recuperação e não depender de Keycloak para o bootstrap.
- **Projeto:** catálogo e estado persistidos. Preparação valida, pula etapas íntegras, aguarda ações manuais necessárias e para ao concluir ou apresentar uma falha. Catálogo não implica deploy.

## Modelo conceitual

- **Node:** identificador estável, endereço SSH, usuário, porta, referência à chave/agent, SO descoberto, função Kubernetes (`control-plane`/`worker`), flag independente de serviço DNS (`none`/`ns1`/`ns2`), estado de instalação, IPs observados e estado do registro DNS.
- **Cluster:** distribuição e versão, control plane atual, política de agendamento, configuração de rede e referências a workers.
- **Project:** identificador, nome, hostname, tipo, configuração, estado de preparação, releases e estratégia própria de backup/restauração.
- **DNS record:** zona autoritativa, hostname, tipo, TTL, estado de gerenciamento e último valor confirmado; nunca incluir segredos no registro.
- **Run/Step:** operação, nó-alvo, comandos/ações executados, duração, estado, saída redigida e erro recuperável.
- A remoção no inventário é local. A remoção futura do cluster terá drain e confirmação; não desinstala Kubernetes nem apaga DNS por padrão.

## Fluxos principais

### 1. Adicionar um nó

1. Solicitar hostname/endereço SSH, usuário, porta e função desejada.
2. Verificar fingerprint SSH; exigir confirmação na primeira conexão e respeitar `known_hosts` depois disso.
3. Descobrir SO/versão/arquitetura, recursos, sudo, rede e IP público/privado observável.
4. Avaliar suporte da distribuição Kubernetes e apresentar bloqueios/avisos.
5. Mostrar plano de mudanças e pedir confirmação antes de provisionar.
6. Executar etapas, registrar progresso, verificar cada etapa e permitir retomada.

### 2. Preparar um projeto

1. Criar/selecionar o projeto do catálogo; nenhum deploy é iniciado por semeadura.
2. Validar pré-requisitos e mostrar o hostname, recursos, permissões e mudanças previstas.
3. Executar automaticamente etapas verificáveis, pulando as já satisfeitas.
4. Aguardar uma ação manual (por exemplo, delegação DNS ou configuração SMTP) e validar antes de prosseguir.
5. Instalar recursos Kubernetes, validar DNS/TLS e as sondas obrigatórias `/health` (liveness) e
   `/ready` (readiness) e salvar o estado do projeto. O deploy usa rolling update
   (`maxUnavailable: 0`): a versão antiga continua no ar até o pod novo ficar pronto.
6. Exibir estado final e procedimento de backup/restauração próprios do projeto.

### 3. Criar e expandir o cluster

1. Confirmar estratégia de rede entre nós e requisitos de firewall/portas.
2. Configurar VPN se selecionada, verificar rotas e nomes alcançáveis e só então prosseguir.
3. Instalar o control plane no nó definido.
4. Configurar o taint para evitar workloads nele por padrão.
5. Gerar token de ingresso com escopo/vida útil mínimos, sem expô-lo em logs.
6. Ingressar workers individualmente e validar `Ready`, papéis e política de agendamento.

### 4. Operar DNS e delegação

1. Configurar primário/secundário autoritativos nos hosts e validar transferência autenticada e resposta em UDP/TCP 53.
2. Exibir glue, NS e DS necessários; solicitar que o usuário faça as mudanças manualmente no registrador.
3. Validar resolução autoritativa e DNSSEC antes de considerar a delegação concluída.
4. Criar registros de projetos e ACME DNS-01; verificar DNS e certificados.
5. Importar os registros atuais de e-mail/sites manualmente antes da delegação; a automação inicial não os copia.

### 5. Alterar/remover funções e nós

- “Definir master” altera o inventário e inicia um procedimento próprio; não é apenas trocar uma etiqueta.
- Adicionar/mover control plane exige verificar compatibilidade da distribuição, backup e estratégia de estado/etcd.
- Remover worker do cluster requer drain, tratamento de workloads e confirmação antes de remover o nó; não destruir dados por padrão.
- Um cluster com dois servidores e um único control plane **não é HA**. Perder o control plane interrompe operações de gerenciamento; o comportamento dos workloads restantes depende da distribuição e do estado do cluster.

## Segurança e confiabilidade

- Host key checking habilitado; nenhuma opção equivalente a `StrictHostKeyChecking=no` no fluxo padrão.
- Sem autenticação SSH por senha guardada no app.
- Usuário remoto com privilégios mínimos; `sudo` solicitado somente para etapas que precisam dele.
- Preflight e plano de execução visíveis antes de alterações; confirmação especial para reset, drain, remoção de DNS e promoção/reconfiguração do control plane.
- Token DNS limitado à zona e às operações necessárias, armazenado fora do banco de inventário e redigido de logs/erros.
- Validar hostname, endereço, nome de registro, argumentos e saídas antes de persistir/executar.
- Timeout, cancelamento e captura de exit code para cada operação; falha não pode aparecer como sucesso.
- Evitar registrar tokens de join, chaves privadas, variáveis secretas e conteúdo sensível de configuração.
- Backup do estado relevante do cluster antes de mudança de control plane; explicar o procedimento e os limites de restauração.
- Sem atualizações silenciosas de sistema, mudanças de firewall ou exposição de portas sem plano e autorização.

## Fases de implementação

### Fase 0 — Decisões e inventário

- Coletar as respostas pendentes abaixo.
- Executar descoberta somente leitura nos dois VPS.
- Confirmar conectividade, recursos, versões de SO, provedor DNS, domínio/subdomínio e política de firewall.
- Confirmar compatibilidade do K3s com os SOs/recursos encontrados e validar a estratégia WireGuard planejada.

**Saída:** matriz de suporte/requisitos e plano de instalação por nó, aprovado antes de mutações.

### Fase 1 — Esqueleto Bun, API local e SPA

- [x] Inicializar projeto Bun + TypeScript estrito, SPA React/Tailwind, API local e documentação.
- [x] Criar imagem Docker com runtime Bun, OpenSSH, `kubectl` e ferramentas WireGuard.
- [x] Fazer `bun start` construir e executar via Docker Compose.
- [x] Criar persistência SQLite local para inventário de nós.
- [x] Mostrar status SSH separado de status Kubernetes e contagem online/offline.
- [x] Implementar tabela inicial de nós, filtro por erros SSH, busca, adição por hostname, exclusão local e definição de control plane.
- [x] Definir automaticamente o primeiro nó como control plane e novos nós como workers.
- [x] Trocar control plane no inventário rebaixando automaticamente o anterior para worker.
- [x] Bloquear exclusão do control plane enquanto houver outros nós sem substituição.
- [x] Adicionar testes de API local, validação hostname/IP, status e transições de função.
- [x] Implementar confirmação explícita de fingerprint antes de gravar uma nova host key em `known_hosts`.
- [x] Adicionar ação explícita para instalar K3s no primeiro control plane ou integrar workers ao control plane existente.
- [x] Mostrar as etapas de preparação e o estado K3s/Ready observado pelo control plane.
- [x] Persistir e servir o catálogo inicial de `auth.hoda5.com` e `net.teintinu.com`; gestão DNS integra o `net` e os nameservers não são projetos Kubernetes.
- [x] Anunciar `k8s.hoda5.com` no certificado do K3s e apontar o URL de ingresso de workers para esse endpoint.
- [ ] Implementar wizards de preparação por projeto, autenticação OIDC e ciclo de vida de releases.
- [x] Converter a preparação em wizard automático, com validação por etapa e salto de itens já íntegros.
- [x] Aguardar apenas ações manuais necessárias ou problemas; revalidar SSH periodicamente e retomar automaticamente após a autorização da chave.
- [x] Exibir etapas concluídas e puladas com o estado “Validado” e indicador verde; parar ao concluir e apresentar o resultado.
- [x] Distinguir SSH não configurado de host offline e usar o hostname como identidade única, migrando inventários existentes.
- [x] Separar a coluna de usuário SSH e remover a coluna de conexão redundante.
- [x] Configurar UFW no Linux, preservar a porta SSH cadastrada e restringir regras de cluster aos nós cadastrados.
- [x] Adicionar coluna **Flags DNS** com papéis exclusivos NS1/NS2, independentes do papel Kubernetes.
- [x] Testar resposta SOA do peer por UDP/TCP 53 e registrar o resultado com validade de 24 horas.
- [x] Agrupar diagnóstico, preparação, teste manual de firewall, promoção de worker no inventário a control plane e exclusão local no menu de ações do nó.
- [x] Validar suíte de testes e typecheck após atualizar esta fase.

**Aceite:** SPA mostra tabela e status SSH/Kubernetes sem confundi-los, armazena e lista nós, exige confirmação para exclusão local e apresenta erros sem ocultá-los. A preparação inicial de K3s é iniciada explicitamente pelo usuário ao abrir o wizard; depois disso, valida e executa as etapas automaticamente, pula itens já íntegros, aguarda ações manuais necessárias, retoma quando elas forem concluídas e para ao apresentar o resultado ou uma falha.

### Fase 2 — SSH e descoberta

- [x] Coletar distribuição/versão, kernel, arquitetura, CPU, memória, disco raiz (usado/total/disponível), systemd, curl, privilégios e estado do K3s por SSH em modo somente leitura.
- [x] Expor diagnóstico sob demanda e persistir CPU, memória e disco por nó no SQLite, com horário de coleta para distinguir observações atuais de antigas.
- [x] Coletar interfaces/endereço, rotas, sockets de portas relevantes, regras UFW selecionadas, estado UFW/firewalld/apt-get e resumo WireGuard sem revelar chaves de peers; apresentar alertas de listener/regra API abrangente e ausência de handshake VPN.
- [x] Resolver o hostname de cada nó a partir de outro nó registrado, armazenar o único IPv4 público resolvido e apresentar o peer e o horário da observação; falhar explicitamente para resultados ausentes, privados ou ambíguos.
- [x] Incluir sockets e regras UFW da porta DNS/53 no diagnóstico do host.
- [x] Executar automaticamente os testes de firewall DNS ao iniciar o app e depois a cada 20 minutos, salvando resultados por direção.
- Completar monitoramento SSH com timeouts e cancelamento; a SPA já monitora SSH e cadastra host keys novas após confirmação.
- Definir e testar matriz de compatibilidade explícita por distribuição/versão e produzir plano de mudanças aprovado antes do provisionamento.

**Aceite parcial:** o painel executa diagnóstico repetível por host, apresenta inventário de rede e bloqueios observáveis sem mudanças remotas. Ainda faltam a matriz certificada de SOs e o plano de mudanças aprovado.

### Fase 3 — DNS autoritativo e delegação

- [x] Adicionar flags exclusivas `NS1`/`NS2` aos nós do inventário, sem alterar o papel K3s.
- [x] Implementar teste remoto de ponta a ponta: um VPS consulta o SOA de `hoda5.com` no peer por UDP e TCP/53; persistir o resultado por 24 horas e não modificar firewall.
- [x] Exibir no assistente do projeto `net.teintinu.com` um requisito de glue separado para cada nameserver, detectar o IPv4 pelo outro nó, mostrar a origem/horário e orientar a confirmar o IP público fixo no provedor antes do cadastro.
- [x] Manter dentro do wizard as confirmações manuais dos dois glue records, associadas ao VPS e IPv4 observados; executar o teste SOA de firewall NS1 ↔ NS2 nos dois sentidos sem sair do wizard.
- [x] Adicionar importação local dos arquivos de zona exportados pelo provedor DNS atual, preservando cópias no SQLite e validando SOA, NS do ápice, diretivas permitidas e limite de tamanho antes de substituir os arquivos importados.
- [ ] Confirmar os IPv4 públicos atuais e preparar os serviços DNS autoritativos diretamente nos hosts Linux atualmente atribuídos às flags NS1/NS2 (não dentro do K3s). O wizard já executa essa preparação; falta rodá-la nos VPS reais, o que está bloqueado até os dois arquivos de zona serem importados e revisados no app.
- [x] Instalar e configurar BIND9 como primário `ns1` e secundário autenticado `ns2`, com DNSSEC e recursão pública desativada, depois de importar e revisar os arquivos de zona.
- [x] Criar e validar na zona `teintinu.com` o registro `net.teintinu.com` apontando para o endpoint público que será definido para o gerenciador (edição local pelo wizard; publicação ao rodar o passo do BIND9).
- [x] Criar wizard que valida a resposta autoritativa em UDP/TCP 53, a replicação do secundário, as assinaturas DNSSEC e a extração dos DS. O teste entre peers comprova serviço e caminho de rede efetivos; a revisão de regras/firewall do provedor continua manual e explícita.
- [x] Validar a delegação pública (NS, DS e resolução de `net.teintinu.com`) a partir de um nó, com evidência salva por 24 horas.
- [ ] Guiar a configuração manual de glue records e DS na Name.com e a delegação de `hoda5.com` e `teintinu.com`; o wizard já exibe os valores e valida o resultado público.
- Preparar apenas registros dos projetos e ACME DNS-01; alertar que registros preexistentes precisam de migração manual.
- Implementar exportação/restauração de zonas e configuração do serviço autoritativo.

**Aceite:** ns1 e ns2 (nos VPS atualmente atribuídos às flags) respondem autoritativamente com DNSSEC válido para `hoda5.com` e `teintinu.com`, passam o teste mútuo de firewall/DNS e o secundário serve as zonas quando o primário ou Kubernetes estiver indisponível. Ambos os domínios estão delegados aos dois nameservers no Name.com e `net.teintinu.com` resolve publicamente por meio da zona `teintinu.com`. Só então avançar para `k8s.hoda5.com`.

### Fase 4 — Rede e provisionamento Kubernetes

- [ ] Após delegação DNS validada, configurar VPN entre nós e gerenciador e validar rota privada.
- [x] Definir endpoint comum `k8s.hoda5.com:6443`; incluir SAN TLS no control plane novo e usar o endpoint no ingresso dos workers.
- [x] Publicar o endpoint `k8s.hoda5.com` automaticamente na zona `hoda5.com` e ingressar workers sem depender de projeto: usa o endpoint público quando ele resolve para o control plane e, caso a delegação ainda esteja pendente no registrador, usa o hostname do control plane (já presente no certificado). O app reavalia e converge o endpoint público sozinho.
- [ ] Mover consultas/ações da API Kubernetes para o endpoint DNS comum via VPN; SSH continua reservado ao bootstrap e operações de host.
- Restringir a API do cluster à VPN e não publicar 6443 na Internet.
- [x] Implementar sequência inicial de instalação e verificação K3s por SSH.
- [x] Criar primeiro control plane e ingressar worker usando o token do control plane sem exibi-lo ou persistí-lo pelo app.
- [x] Verificar nós `Ready` pelo control plane e mostrar status Kubernetes na SPA.
- [x] Configurar firewall UFW do sistema operacional antes de iniciar/ingressar o K3s.
- [x] Detectar serviço K3s existente parado, iniciar apenas o `k3s` ou `k3s-agent` compatível com o papel cadastrado e validar o estado sem reinstalar nem apagar dados.
- [x] Reparar automaticamente agente com URL de ingresso errada (reescreve K3S_URL/K3S_TOKEN, reinicia e valida Ready) e persistir operações para sobreviver a reinícios do app.
- Implementar política explícita de agendamento e remoção segura de workers.
- Fechar estratégia VPN e automatizar o firewall de rede do provedor antes de ingressar servidores pela rede pública.
- Persistir histórico e permitir retomar operações após reinício do app ou falha durante instalação.

**Aceite parcial:** preparação K3s funcional em Linux com systemd e SAN do endpoint comum configurado para novas instalações. A instalação e o uso de `k8s.hoda5.com` continuam subordinados à fase DNS; VPN, consulta da API pelo endpoint, retomada persistente e remoção segura ainda estão pendentes.

### Fase 5 — Operação, documentação e recuperação

- Implementar Keycloak, Gmail SMTP por senha de app, cadastro fechado, MFA administrativo e roles do realm.
- Proteger `net` com OIDC obrigatório e role `net.teintinu:k8s-admin`; provisionar a conta inicial no bootstrap seguro.
- Implementar módulo de gestão DNS dentro do `net`, protegido pela role `dns.hoda5.com:dns-admin`, para administrar `ns1.hoda5.com` e `ns2.hoda5.com`.
- [x] Implementar backup/restauração do gerenciador (`net`) com senha escolhida na exportação: banco, zonas, identidade SSH e segredo TSIG em arquivo AES-256-GCM/scrypt, restauração offline por CLI e data do último backup no wizard.
- [ ] Implementar backup/restauração por projeto (Keycloak e aplicações), além do gerenciador.
- [x] Publicação automática dos projetos: validação de DNS/DNSSEC/delegação, reconciliação do registro, cert-manager + emissor Let's Encrypt (HTTP-01), Ingress com TLS, deploy do Keycloak/Postgres e do gerenciador, verificação de certificado e HTTPS, com retries e correção automática do control plane.
- [x] Importação de imagem de container direto no containerd do K3s pelo painel (streaming por SSH, sem gravar arquivo no servidor).
- Implementar acompanhamento de execuções, retomada, diagnóstico e limpeza não destrutiva.
- Documentar pré-requisitos, permissões, custos, portas, backup, limitações e passos manuais.
- Validar erros e falhas simuladas, remoção segura de worker e restauração documentada.

**Aceite:** fluxo ponta a ponta repetível em VPS de teste e documentação suficiente para operar sem acesso ao código.

## Estratégia de testes

- Testes unitários para parsing/validação, transições de estado, comparação de IPs, regras de agendamento e redaction.
- Testes dos adaptadores com respostas de API e execução SSH simuladas; nenhum teste unitário deve acessar servidores reais.
- Testes de integração em VMs descartáveis para cada distribuição/versão explicitamente suportada.
- Testes de idempotência: executar a mesma etapa mais de uma vez sem duplicar recursos nem degradar o estado.
- Testes de falha: SSH indisponível, host key divergente, sudo ausente, timeout, DNS sem permissão, IP inalterado e falha no meio da instalação.
- Teste de aceitação com os dois VPS: descoberta, aprovação do plano, rede, cluster pelo endpoint privado, DNS autoritativo/DNSSEC, worker `Ready`, taint do control plane e remoção segura de worker.

## Critérios de pronto do MVP

- O app detecta e explica previamente incompatibilidades, requisitos ausentes e riscos.
- É possível cadastrar os dois VPS e acompanhar descoberta e instalação por etapa.
- O painel exibe conectividade SSH e estado Kubernetes como indicadores distintos.
- Falhas são visíveis, preservam contexto e não são tratadas como sucesso; operações retomáveis não exigem recomeçar do zero.
- Os dois VPS atuais têm IPv4 fixo; a configuração exige confirmação de cada endereço e dos glue records antes da delegação.
- A escolha do master/control plane e a política de workloads são visíveis; workloads não são agendados no control plane por padrão.
- Credenciais não aparecem em arquivos de inventário, logs, argumentos persistidos ou saídas exportadas.
- Remover um nó do inventário não apaga cluster, registro DNS ou dados remotamente sem operação explícita.
- Documentação cobre limitações de HA, requisitos de rede, custos e recuperação.

## Decisões pendentes para as próximas fases

1. **SO e recursos:** descobrir distribuições/versões, vCPU, RAM e disco nos VPS por SSH antes de selecionar uma instalação. O preflight deve coletar esses dados sem mutações.
2. **Kubernetes:** K3s foi escolhido e implementado para o MVP; validar suporte para as distribuições Linux descobertas antes de ampliar a matriz de sistemas suportados.

## Próximo passo

A cadeia DNS já tem implementação completa no app: importar e revisar as duas zonas, editar registros, instalar e validar o BIND9 primário/secundário com DNSSEC, extrair os DS e validar a delegação pública. O próximo passo operacional é executar esse fluxo nos dois VPS reais, com os arquivos de zona exportados do provedor atual: cadastrar os nós, atribuir as flags NS1/NS2, importar e revisar os arquivos, instalar o BIND9 nos dois hosts, publicar glue e DS no Name.com e validar a delegação pública de `hoda5.com` e `teintinu.com`, incluindo a resolução de `net.teintinu.com`. Só depois seguir com WireGuard, o endpoint `k8s.hoda5.com:6443`, ingress/certificados DNS-01, Keycloak e backup criptografado. A troca da marcação local de control plane exige rebaixamento explícito do atual antes da promoção de outro nó; isso não promove ou migra o control plane remoto.
