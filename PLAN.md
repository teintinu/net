# Plano: SPA Bun para provisionar um cluster Kubernetes por SSH

## Objetivo

Criar uma ferramenta local, em Bun e TypeScript, para cadastrar e administrar VPS Linux por SSH, instalar e acompanhar um cluster Kubernetes, gerenciar a função de cada nó e automatizar DNS dinâmico para hosts com IP variável.

O primeiro cenário é um cluster de dois VPS novos, com distribuições Linux diferentes, acessíveis pela internet pública. Um dos hosts tem IP variável. A ferramenta deve manter o control plane livre para workloads por padrão, agendando workloads nos workers sempre que possível.

## Contexto e decisões já informadas

- Interface inicial: SPA local em React/TypeScript/Tailwind, servida por Bun e executada em Docker.
- Ambiente local para desenvolvimento: macOS com Bun 1.3.4; o projeto requer Bun 1.3.0 ou mais recente.
- Autenticação SSH: identidade Ed25519 própria do app, gerada no container e persistida no volume Docker; não armazenar senha SSH nem reutilizar chaves privadas do host.
- Contas SSH nos VPS ainda não estão configuradas; preparar conta administrativa dedicada, autenticação por chave SSH e sudo limitado às operações necessárias.
- Conectividade: os VPS se comunicam pela internet pública; usar WireGuard autogerenciado, com validação de rotas, firewall e endpoint dinâmico.
- Agendamento: workloads devem preferir workers; o control plane só deve executá-los como último recurso, por exceção explícita.
- Domínio `hoda5.com`: DNS autoritativo confirmado na Name.com; o acesso à API já está habilitado.
- DNS dinâmico: usar a API CORE atual da Name.com (não basear a implementação na API v4 legada), com credenciais guardadas fora do inventário e dos logs.
- Se um hostname informado não tiver registro, o app poderá criá-lo pela API Name.com somente após exibir a mudança e receber confirmação.
- Gerenciar registros A e AAAA conforme a disponibilidade de IPv4/IPv6 públicos em cada nó.
- O app deve solicitar os hostnames DNS ao executar a configuração, permitindo ativar, desativar e atualizar o IP do registro associado a cada nó.
- O hostname DNS é o identificador único do nó, nome anunciado ao Kubernetes e alvo SSH; a tabela mantém usuário SSH em coluna separada e não repete o hostname em uma coluna de conexão.
- A SPA mostra contagem de nós SSH online, não configurados ou offline e o estado Kubernetes separadamente. Kubernetes só sai de “desconhecido” após uma consulta `kubectl` válida, inclusive para workers cujo login SSH individual não está configurado.
- Com a identidade SSH do app disponível, a preparação começa ao abrir o wizard; se ela ainda não existir, começa assim que o usuário a gerar pelo próprio wizard. Depois, avança automaticamente após validar cada etapa, sem botão de continuação entre etapas. Etapas já íntegras são puladas e exibidas como “Validado” em verde. O fluxo só aguarda uma ação manual (como autorizar a chave SSH) ou interrompe por um problema; quando o SSH passa a funcionar, a preparação é retomada automaticamente. Ao concluir, o wizard apresenta o resultado e para.
- Host key ausente no primeiro cadastro: buscar fingerprint e só adicionar a `known_hosts` após confirmação explícita; nunca aceitar host key desconhecida/divergente automaticamente.
- Adicionar o primeiro nó marca-o como control plane; nos seguintes, a função inicial é worker.
- Ao definir um novo control plane, o inventário rebaixa automaticamente o control plane anterior para worker, sem alegar que o cluster remoto foi migrado.
- A opção atual de excluir remove só o cadastro local. Quando a remoção de cluster existir, deve incluir drain do nó e confirmação; não deve destruir VPS nem apagar DNS implicitamente.
- Excluir o control plane com outros nós cadastrados é bloqueado até o usuário definir outro control plane.
- O app é executado em container Docker; `bun start` constrói a imagem e sobe o Docker Compose. O container inclui Bun, OpenSSH, `kubectl` e ferramentas WireGuard; inventário, known_hosts e identidade SSH própria ficam no volume de dados.
- Distribuição Kubernetes, distribuições/versões Linux e recursos dos VPS ainda serão decididos ou descobertos.
- Itens futuros deste plano permanecem sujeitos à validação das decisões e dos pré-requisitos listados nas fases abaixo.

## Princípios de implementação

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

## Provedor DNS selecionado

O DNS autoritativo de `hoda5.com` está na Name.com, e o usuário confirmou que o acesso à API está habilitado. O MVP deve integrar diretamente com esse provedor; não há necessidade planejada de migrar nameservers.

A documentação atual da Name.com descreve a API CORE v1 em `https://api.name.com/core/v1`, com autenticação HTTP Basic usando usuário e API token. Usar a API CORE, não iniciar uma integração nova com a API v4 legada, cuja documentação indica sunset durante 2026. O custo adicional de uso da API/DNS e eventuais limites devem ser confirmados na conta/termos da Name.com antes do lançamento; o custo de renovação do domínio continua sendo separado.

Credenciais devem ser lidas de armazenamento seguro local ou variável de ambiente e nunca persistidas no inventário, argumentos salvos ou logs. A criação, ativação, desativação, atualização e remoção de registros são ações distintas; remover um registro exige confirmação própria.

Referências oficiais:

- [Name.com CORE API overview](https://docs.name.com/api/v1/overview.md)
- [Name.com API authentication](https://docs.name.com/guides/authentication.md)
- [Name.com API documentation](https://docs.name.com/)

## Escopo do MVP

### Incluído

- Cadastro, listagem, inspeção, remoção lógica e alteração de função dos nós.
- Descoberta por SSH, com relatório legível do estado e compatibilidade.
- Preflight: SSH, sudo, SO, arquitetura, CPU/RAM/disco, relógio, portas e conectividade.
- Um único control plane inicialmente; um ou mais workers suportados pelo modelo de dados.
- Instalação guiada da distribuição Kubernetes aprovada, configuração do control plane e ingresso/remoção segura de workers.
- Configuração de taint `NoSchedule` no control plane por padrão e visualização de exceções.
- Acompanhamento por etapa, saída de comandos, duração, estado, erros e opção de retomar.
- DNS dinâmico por nó: habilitar/desabilitar o gerenciamento do registro, consultar IP atual e atualizar registro A/AAAA conforme suporte do provedor.
- Adaptador de DNS separado da lógica de cluster, inicialmente implementando apenas o provedor escolhido.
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
SPA React/TypeScript/Tailwind em container Docker
├── Inventário e estado local
├── Descoberta e preflight
├── Orquestrador de etapas (planejar → confirmar → executar → verificar)
├── Adaptador SSH (OpenSSH, identidade persistida e known_hosts)
├── Adaptador da distribuição Kubernetes escolhida
├── Adaptador de rede/VPN escolhido
└── Adaptador DNS escolhido
       └── API do provedor DNS
```

- **SPA:** React + TypeScript + Tailwind, servida pela API local em Bun; a imagem de execução é iniciada via Docker Compose.
- **SSH:** invocar OpenSSH no container em modo não interativo usando a identidade Ed25519 do app e `known_hosts`; nunca retornar a chave privada por API, nem colocar segredos ou comandos sensíveis nos logs.
- No primeiro cadastro, obter host keys com `ssh-keyscan`, mostrar fingerprint e solicitar `CONFIAR`; manter `StrictHostKeyChecking=yes` e nunca substituir chaves divergentes.
- **Estado local:** inventário e histórico persistidos localmente, com migrações e permissões restritas. A implementação deve escolher a solução de persistência compatível com a versão mínima de Bun e a plataforma-alvo.
- **Execução remota:** operações estruturadas e allowlisted, com validação dos valores interpolados; não habilitar shell arbitrário como atalho.
- **Segredos DNS:** não salvar token em texto claro no inventário. No MVP, aceitar variável de ambiente ou armazenamento seguro do sistema, conforme decisão de plataforma; nunca registrar o valor.
- **Progresso:** cada ação tem estado (`pending`, `running`, `succeeded`, `failed`, `skipped`), timestamps, resumo, saída redigida e instrução de recuperação.
- **DNS:** interface de provedor com operações explícitas de verificar, ativar, desativar e atualizar registro. Estado “desativado” significa parar atualizações; remoção do registro DNS é uma ação distinta que exige confirmação.

## Modelo conceitual

- **Node:** identificador estável, endereço SSH, usuário, porta, referência à chave/agent, SO descoberto, função (`control-plane`/`worker`), estado de instalação, IPs observados e estado do registro DNS.
- **Cluster:** distribuição e versão, control plane atual, política de agendamento, configuração de rede e referências a workers.
- **DNS record:** provedor/zona, hostname, tipo, TTL, estado de gerenciamento e último IP confirmado; nunca incluir o token no registro.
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

### 2. Criar e expandir o cluster

1. Confirmar estratégia de rede entre nós e requisitos de firewall/portas.
2. Configurar VPN se selecionada, verificar rotas e nomes alcançáveis e só então prosseguir.
3. Instalar o control plane no nó definido.
4. Configurar o taint para evitar workloads nele por padrão.
5. Gerar token de ingresso com escopo/vida útil mínimos, sem expô-lo em logs.
6. Ingressar workers individualmente e validar `Ready`, papéis e política de agendamento.

### 3. Atualizar DNS dinâmico

1. Descobrir o IP público observado pelo próprio host, sem confiar apenas em um endereço digitado.
2. Comparar IP observado com o registro DNS atual e exibir a mudança.
3. Atualizar somente após autorização/configuração explícita, usando token com escopo mínimo.
4. Verificar o resultado via API e consulta DNS; reportar erro e preservar o registro anterior quando viável.
5. Permitir pausar atualizações; exclusão de registro requer comando e confirmação separados.

### 4. Alterar/remover funções e nós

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
- Escolher distribuição Kubernetes e estratégia VPN com base nos resultados.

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
- [x] Converter a preparação em wizard automático, com validação por etapa e salto de itens já íntegros.
- [x] Aguardar apenas ações manuais necessárias ou problemas; revalidar SSH periodicamente e retomar automaticamente após a autorização da chave.
- [x] Exibir etapas concluídas e puladas com o estado “Validado” e indicador verde; parar ao concluir e apresentar o resultado.
- [x] Distinguir SSH não configurado de host offline e usar o hostname como identidade única, migrando inventários existentes.
- [x] Separar a coluna de usuário SSH e remover a coluna de conexão redundante.
- [x] Configurar UFW no Linux, preservar a porta SSH cadastrada e restringir regras de cluster aos nós cadastrados.
- [x] Validar suíte de testes e typecheck após atualizar esta fase.

**Aceite:** SPA mostra tabela e status SSH/Kubernetes sem confundi-los, armazena e lista nós, exige confirmação para exclusão local e apresenta erros sem ocultá-los. A preparação inicial de K3s é iniciada explicitamente pelo usuário ao abrir o wizard; depois disso, valida e executa as etapas automaticamente, pula itens já íntegros, aguarda ações manuais necessárias, retoma quando elas forem concluídas e para ao apresentar o resultado ou uma falha.

### Fase 2 — SSH e descoberta

- Completar conexão via OpenSSH usando a identidade própria do app, validação de host key, timeouts e cancelamento. A SPA monitora SSH e cadastra host keys novas após confirmação.
- Coletar SO/versão, arquitetura, recursos, sudo, interfaces, rotas e portas relevantes.
- Produzir relatório de preflight e detectar incompatibilidades sem alterar o host.

**Aceite:** descoberta repetível nos dois sistemas e sem mudanças remotas.

### Fase 3 — DNS dinâmico

- Implementar interface do provedor DNS escolhido e fluxo de credenciais seguro.
- Criar operações separadas para consultar, habilitar, desabilitar, atualizar e remover registro.
- Verificar IPv4/IPv6, idempotência, escopo do token, erros de API e logs redigidos.

**Aceite:** atualizar um registro de teste sem alterar outros registros nem revelar credenciais.

### Fase 4 — Rede e provisionamento Kubernetes

- Fechar escolha de VPN e regras de firewall.
- [x] Implementar sequência inicial de instalação e verificação K3s por SSH.
- [x] Criar primeiro control plane e ingressar worker usando o token do control plane sem exibi-lo ou persistí-lo pelo app.
- [x] Verificar nós `Ready` pelo control plane e mostrar status Kubernetes na SPA.
- [x] Configurar firewall UFW do sistema operacional antes de iniciar/ingressar o K3s.
- Implementar política explícita de agendamento e remoção segura de workers.
- Fechar estratégia VPN e automatizar o firewall de rede do provedor antes de ingressar servidores pela rede pública.
- Persistir histórico e permitir retomar operações após reinício do app ou falha durante instalação.

**Aceite parcial:** preparação K3s funcional em Linux com systemd; o primeiro nó pode agendar workloads e workers são verificados como `Ready`. VPN, firewall, retomada persistente e remoção segura ainda estão pendentes.

### Fase 5 — Operação, documentação e recuperação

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
- Teste de aceitação com os dois VPS: descoberta, aprovação do plano, rede, cluster, DNS dinâmico, worker `Ready`, taint do control plane e remoção segura de worker.

## Critérios de pronto do MVP

- O app detecta e explica previamente incompatibilidades, requisitos ausentes e riscos.
- É possível cadastrar os dois VPS e acompanhar descoberta e instalação por etapa.
- O painel exibe conectividade SSH e estado Kubernetes como indicadores distintos.
- Falhas são visíveis, preservam contexto e não são tratadas como sucesso; operações retomáveis não exigem recomeçar do zero.
- O host com IP variável atualiza somente o registro explicitamente associado a ele, e é possível pausar essa automação.
- A escolha do master/control plane e a política de workloads são visíveis; workloads não são agendados no control plane por padrão.
- Credenciais não aparecem em arquivos de inventário, logs, argumentos persistidos ou saídas exportadas.
- Remover um nó do inventário não apaga cluster, registro DNS ou dados remotamente sem operação explícita.
- Documentação cobre limitações de HA, requisitos de rede, custos e recuperação.

## Decisões pendentes para as próximas fases

1. **SO e recursos:** descobrir distribuições/versões, vCPU, RAM e disco nos VPS por SSH antes de selecionar uma instalação. O preflight deve coletar esses dados sem mutações.
2. **Kubernetes:** selecionar a distribuição após o diagnóstico. Recomendação inicial k3s, sujeita à comparação com kubeadm/RKE2 para requisitos upstream/segurança e com MicroK8s para compatibilidade.

## Próximo passo

Solicitar os hostnames DNS durante a execução. Gerenciar registros ausentes somente após confirmação e atualizar A/AAAA conforme os IPs públicos detectados. Coletar SO/recursos dos VPS; escolher distribuição Kubernetes após a descoberta. A troca da marcação local de control plane exige rebaixamento explícito do atual antes da promoção de outro nó; isso não promove ou migra o control plane remoto.
