# kube-node-manager

SPA local em React, TypeScript e Tailwind, executada em um container Docker, para preparar VPS Linux e acompanhar um cluster Kubernetes K3s por SSH.

## Requisitos

- Bun 1.3.0 ou mais recente.
- Docker com Docker Compose.

## Instalação e execução

```bash
bun start
```

`bun start` constrói a imagem e executa `docker compose up --build`. Abra [http://localhost:17777](http://localhost:17777). A porta 17777 é publicada apenas em loopback; o app não fica acessível publicamente por padrão. O container inclui Bun, OpenSSH, `kubectl` e ferramentas WireGuard e persiste inventário, identidade SSH do app e `known_hosts` em um volume Docker. Para outra porta no host, defina `APP_PORT`; a porta interna do container permanece 17777.

## Painel

O painel também mostra o catálogo persistido no SQLite: `auth.hoda5.com` (Keycloak) e `net.teintinu.com` (gerenciador, incluindo a gestão DNS). Os nomes permanentes dos nameservers são `ns1.hoda5.com` e `ns2.hoda5.com`; as flags NS1/NS2 do inventário indicam quais VPS estão atribuídos a eles no momento, e esses VPS podem mudar. Cada glue record deve apontar para o IPv4 público atual e fixo/reservado do VPS que estiver com a flag correspondente. O serviço DNS autoritativo roda diretamente no Linux desses VPS, fora de Kubernetes; não é necessário contratar servidores adicionais. **Preparar projeto** abre uma verificação de pré-requisitos, não inicia implantação. Em bases existentes, a entrada antiga `dns.hoda5.com` é removida do catálogo.

O ícone junto ao hostname distingue control plane e worker com um popover explicativo. A identidade única do nó é seu hostname e a tabela separa o usuário SSH.

O painel inicial lista os nós por hostname (identificador único), usuário SSH e estados SSH/Kubernetes. A função control plane/worker é indicada pelo ícone do nó com um popover explicativo, sem coluna adicional. A coluna **Flags DNS** atribui `NS1` ou `NS2` a cada VPS independentemente do papel Kubernetes; cada flag só pode estar em um nó. O estado SSH distingue `Online`, `Não configurado` e `Offline`; Kubernetes só é considerado conhecido quando uma consulta `kubectl` válida informa o estado, inclusive para workers cuja própria autenticação SSH ainda não foi configurada.

- **Operação manual por padrão**: o app publicado roda com `KUBE_NODE_MANAGER_DISABLE_SCHEDULERS=1`. Nada é aplicado, publicado ou verificado em segundo plano — as rotinas descritas como automáticas abaixo só rodam quando você abre **Preparar projeto** (ou com os schedulers explicitamente ligados).
- Adicionar nó solicita hostname DNS, usuário SSH e porta. IP não é aceito e o hostname é a identidade e o nome do nó. O primeiro nó vira control plane no inventário; o inventário anterior é migrado sem a coluna de nome duplicada.
- **Acesso SSH** gera uma chave Ed25519 exclusiva do app dentro do container. Autorize a chave pública no usuário SSH de cada VPS antes de testar a conexão; se ainda não estiver autorizada ao preparar o nó, o wizard a exibe e aguarda até detectar o acesso. A chave privada não é exibida nem copiada do computador host.
- Na primeira conexão, o app mostra o fingerprint SSH. Confira-o por um canal confiável antes de confirmar. A chave é gravada no `known_hosts` persistente do container somente após aprovação.
- Definir outro control plane rebaixa o papel local do anterior para worker. Isso não migra o control plane remoto.
- **Preparar nó** abre um wizard que começa a validação e a preparação automaticamente. O app verifica cada etapa e segue sem pedir confirmação entre elas; etapas já íntegras são puladas. Se a chave SSH ainda não estiver autorizada, o wizard mostra a chave pública, aguarda a ação manual e verifica o acesso periodicamente, retomando sozinho quando funcionar. Se a identidade SSH do app ainda não existir, gere-a no próprio wizard; a preparação começa automaticamente após a geração. Se encontrar o serviço K3s parado, o app identifica se é `k3s` ou `k3s-agent` e tenta iniciar apenas o serviço correspondente ao papel do nó, preservando a instalação existente; não reinstala nem remove dados. Se não puder identificar ou retomar o serviço com segurança, interrompe e mostra o estado validado. Ao concluir todas as etapas, o wizard para e apresenta o resultado.
- **Diagnosticar sistema** executa uma coleta somente leitura por SSH de distribuição/versão Linux, kernel, arquitetura, CPU, memória, espaço usado/total/livre na raiz, interfaces, endereços, rotas, sockets das portas relevantes, estado do UFW/firewalld, regras UFW selecionadas, WireGuard e estado do K3s. CPU, memória e disco usado/total são gravados no SQLite por nó e mostrados na tabela. O app também pede a um peer registrado para resolver o hostname do nó e salva o IPv4 único observado; isso não prova que o registro DNS corresponde ao IP da interface nem que o IP é fixo. Se a resolução falhar ou retornar múltiplos IPv4, o erro é exibido e nenhum endereço é escolhido. Exibe um preflight com impedimentos e alertas de recursos; um serviço K3s parado é um aviso recuperável pelo wizard. Sinaliza listener da API em todas as interfaces, regra UFW ativa da API liberada a qualquer origem, ausência de interface WireGuard e peers sem handshake recente. Esses sinais não provam, isoladamente, exposição pública nem conectividade ponta a ponta. Exige a chave SSH do app e host key já confiada; o diagnóstico não altera o VPS e não substitui testes de compatibilidade da distribuição.
- Os testes de firewall DNS também rodam na inicialização e, com os schedulers ligados, a cada 20 minutos para os nós marcados NS1/NS2, nos dois sentidos quando ambos estão atribuídos. O resultado fica salvo no SQLite e visível na coluna **Flags DNS**. O menu **Ações** de cada nó permite executar o teste manualmente, com ícone próprio; o teste faz uma consulta SOA autoritativa para `hoda5.com` por UDP/53 e TCP/53, sem alterar firewall nem substituir a revisão das regras no provedor.
- No assistente de `net.teintinu.com`, o cadastro de glue é dividido em dois requisitos: **Passo NS1** (`ns1.hoda5.com`) e **Passo NS2** (`ns2.hoda5.com`). Ao abrir o assistente, o app consulta cada hostname a partir do outro nó nameserver e exibe o IPv4 único resolvido, identificando o peer usado. O valor é uma observação DNS atual, não confirmação de endereço atribuído ou fixo; confirme no provedor antes de cadastrar. Se a resolução falhar ou retornar múltiplos IPv4, o app exibe o erro em vez de escolher um endereço. As flags NS1/NS2 identificam os VPS atualmente atribuídos e podem mudar. No Name.com, selecione `hoda5.com` no gerenciamento de domínios e procure a opção de registrar hostname/child nameserver (glue): informe o FQDN estável do passo (`ns1.hoda5.com` ou `ns2.hoda5.com`) e o IPv4 confirmado, depois confira o item salvo na lista. Volte ao wizard e use **Já cadastrei NS1/NS2 no Name.com** para registrar sua confirmação. A confirmação fica salva no inventário e só continua válida para o mesmo VPS e IPv4 observado; ela não é uma consulta automática ao registrador. O wizard fica aberto para fazer cada etapa. O nome da seção pode variar; não confunda registro de hostname com troca dos nameservers delegados. Glue não é CNAME nem apenas um registro A na zona atual. Não altere a delegação NS até os dois serviços autoritativos estarem prontos, os registros atuais (inclusive e-mail) terem sido migrados, as respostas externas em UDP/TCP 53 terem sido validadas e o DNSSEC estar configurado.
- Antes da configuração de BIND9, o wizard aceita os arquivos de zona exportados do DNS atual. Preserve todos os registros e ajuste o SOA para `ns1.hoda5.com.` e os NS do ápice para `ns1.hoda5.com.` e `ns2.hoda5.com.`. A validação local bloqueia `$INCLUDE`, `$GENERATE`, diretivas desconhecidas, registros fora da zona, CNAME coexistindo com outros tipos, SOA/NS do ápice ausentes, arquivos com mais de 256 KiB e caracteres de controle; arquivos inválidos não substituem os arquivos previamente importados. A importação só grava cópias no SQLite e não altera VPS ou DNS público.
- Depois da importação, cada zona aparece com o resumo dos registros (quantidade por tipo, SOA/serial, NS do ápice, endereços do ápice, MX/SPF/DMARC/DKIM, `net.teintinu.com`) e com avisos sobre registros essenciais ausentes. **Revisar e confirmar** é obrigatório nas duas zonas: a instalação do BIND9 e o bloqueio de ingresso de workers usam esse estado. Reimportar um arquivo idêntico preserva a revisão; conteúdo diferente (inclusive serial novo) volta para "revisão pendente".
- O passo de registros permite gravar/remover registros na cópia local da zona (por exemplo, criar `net.teintinu.com` com o endereço público do gerenciador). Essas edições não são publicadas automaticamente: elas só passam a existir no serviço autoritativo quando o passo do BIND9 é executado novamente. SOA e NS do ápice não podem ser editados por esse formulário.
- A configuração do BIND9 (executada automaticamente) grava as zonas em `/var/lib/bind`, o diretório que o perfil AppArmor do Ubuntu/Debian permite escrever — em `/etc/bind` o `named` não consegue gerar as zonas assinadas. O app ajusta dono (`bind:bind`), permissões (`0775`) e negocia o **serial do SOA** com o servidor antes de reescrever cada zona (o serial nunca regride, senão o `named` recusa a recarga e deixa de assinar). Se o UFW estiver ativo, libera TCP/53 e UDP/53 e restringe a transferência ao peer.
- **Instalar e configurar BIND9** executa, por SSH, a instalação dos pacotes `bind9`/`bind9-utils`/`bind9-dnsutils`, a gravação de `/etc/bind/named.conf.options` (recursão desativada, transferências restritas, `allow-query-cache none`) e de `/etc/bind/named.conf.local`, a carga das zonas revisadas e a verificação por UDP/TCP 53 no próprio servidor. NS1 é configurado como primário com `dnssec-policy default` e DS extraídos das chaves KSK; NS2 é configurado como secundário com `primaries`/`allow-notify` autenticados por TSIG (segredo aleatório gerado pelo app, guardado no SQLite e nunca retornado pela API). O passo é idempotente, exige as duas zonas revisadas e BIND 9.16 ou superior, e cada execução grava o estado do serviço por nó (versão, zonas, DNSSEC, DS, horário da verificação, erro).
- **Serviço autoritativo (sob demanda)**: ao abrir o wizard, o app faz uma inspeção somente leitura de cada nameserver (BIND9 instalado, versão, serviço ativo, configuração do app aplicada, zonas respondendo, assinatura DNSSEC e DS) e, se algo faltar, instala e configura automaticamente — primeiro o NS1 e depois o NS2. O progresso de cada etapa é gravado e exibido no wizard. Falhas entram em nova tentativa quando o wizard é reaberto (com os schedulers ligados, a cada 2 min com backoff de 10 min após 3 tentativas) e, antes de registrar falha, o app confere o estado real no servidor: se a instalação tiver concluído (por exemplo, um timeout na etapa de DNSSEC), o estado é corrigido para preparado.
- **Zonas do zero**: além da importação, o wizard pode criar as duas zonas sem arquivo (SOA com serial do dia, NS do ápice e glue A de `ns1`/`ns2` com os IPv4 observados, e opcionalmente ápice, `net.teintinu.com` e `mail`+MX). Quando a instalação do BIND9 é iniciada sem zonas, essa criação acontece automaticamente.
- **Registro do projeto automático**: o app lê o status do Ingress de `net.teintinu.com` (`status.loadBalancer.ingress`), publica um registro A por endereço anunciado na zona `teintinu.com`, incrementa o serial do SOA, grava no NS1 e valida a replica no NS2. Se a validação falhar, a zona anterior é restaurada. Se o Ingress não tiver endereço, usa o Service `LoadBalancer` e, por último, os nós permitidos para o projeto. A reconciliação roda ao iniciar, a cada 5 minutos e ao abrir o wizard, e nunca remove registros: se o projeto desaparecer do cluster, o registro fica marcado como órfão.
- **Validar delegação pública agora** consulta, a partir de um nó nameserver, os NS e DS públicos das duas zonas, o endereço do ápice e a resolução de `net.teintinu.com`, e salva o resultado com validade de 24 horas. O app não altera a delegação no registrador; o resultado é evidência da mudança que você fez no Name.com.
- O passo **Firewall DNS validado entre os VPS** tem o botão **Executar teste NS1 ↔ NS2 agora** dentro do wizard. Ele verifica resposta autoritativa SOA por UDP e TCP/53 nos dois sentidos e atualiza o estado do próprio wizard. A ação não altera regras. Os testes DNS seguem rodando na inicialização e, com os schedulers ligados, a cada 20 minutos para os nós marcados NS1/NS2.
- A preparação de DNS vem antes de `k8s.hoda5.com`: atribua NS1/NS2, conclua separadamente os passos de glue, prepare `ns1.hoda5.com` como primário e `ns2.hoda5.com` como secundário, e configure ambos para servir as zonas `hoda5.com` e `teintinu.com`. Na zona `teintinu.com`, crie o registro `net.teintinu.com` apontando para o endpoint público que será definido para o gerenciador; NS2 deve manter uma cópia autoritativa sincronizada da zona. Migre os registros existentes de ambos os domínios e valide externamente UDP/TCP 53 e DNSSEC antes de alterar a delegação no Name.com. Então defina `ns1.hoda5.com` e `ns2.hoda5.com` como nameservers de **ambos** `hoda5.com` e `teintinu.com`, publique os DS correspondentes e confirme a resolução pública de `net.teintinu.com`. Só depois configure VPN, API Kubernetes, certificados e aplicações. Os VPS atribuídos às flags DNS podem mudar; atualize o glue se mudar o IP ou prepare um mecanismo confiável para isso. O serviço DNS autoritativo não será workload Kubernetes.
- No acompanhamento do wizard, etapas concluídas ou puladas aparecem como **Validado**, com indicador verde. Etapas em andamento, com falha ou pendentes têm estados visuais distintos.
- No primeiro nó, a preparação cria um cluster de nó único, e o control plane pode executar workloads. Nos próximos nós, a preparação lê o token de ingresso do control plane por SSH e o transmite ao worker sem exibi-lo nem persistí-lo pelo app.
- O endpoint configurado para a API Kubernetes é `https://k8s.hoda5.com:6443`. Novas instalações do control plane incluem esse hostname no certificado TLS, e workers usam esse endereço para ingressar. O app bloqueia o ingresso de workers até validar atribuição dos nameservers, IPv4/glue, testes de firewall nos dois sentidos, serviço autoritativo, DNSSEC e delegação. O app ainda não cria essa rede nem transfere suas próprias operações Kubernetes para uma conexão direta pela VPN. Instalações K3s existentes não recebem o novo SAN automaticamente.
- A preparação exige host key SSH já confiada, root ou `sudo` sem interação e acesso de saída HTTPS ao instalador oficial do K3s. Configura UFW no Linux: autoriza primeiro a porta SSH cadastrada, instala UFW por `apt-get` se necessário e o ativa sem mudar as políticas padrão existentes. Se UFW estava inativo, serviços de entrada sem regra própria podem deixar de ser acessíveis.
- Para o primeiro control plane, libera os CIDRs internos K3s de pods e serviços (`10.42.0.0/16` e `10.43.0.0/16`), sem abrir as portas de cluster para a Internet. Ao ingressar workers, libera TCP 6443 apenas para IPs resolvidos dos nós cadastrados e UDP 8472 entre esses nós. Regras de origem são adicionadas, não removidas automaticamente; se IPs DNS mudarem, regras antigas poderão precisar de limpeza manual.
- A configuração abrange somente UFW em Ubuntu/Debian. Não desativa firewalld nem altera o firewall de rede/provedor da Hostinger. Se o sistema usa firewalld ou não tem `apt-get`, a preparação para e explica a limitação. A preparação instala pacotes/serviços no VPS e não tem ação automática de rollback.
- Excluir remove apenas o cadastro local. Não desliga/formata o VPS, não remove o nó do Kubernetes e não altera DNS. O control plane não pode ser removido enquanto houver outros nós sem substituição.
- O estado atualiza automaticamente a cada 30 segundos ou pelo botão Atualizar.

## Infraestrutura no painel

O painel traz uma seção **Infraestrutura** (o botão no cabeçalho leva até ela) com dois blocos: o estado de cada VPS (CPU amostrado, carga, memória, swap e disco por ponto de montagem) e o **consumo por repositório** do cluster.

- **Consumo por repositório**: os pods são agrupados por `owner/projeto` do GitHub, não pod a pod. A coluna mostra CPU, memória, disco (PVC) e rede (↓ download / ↑ upload desde o início do pod), cada uma com a fração em relação ao **total de todos os repositórios**. Ao clicar no repositório, a linha expande e lista todos os pods daquele repositório com o uso de cada um e o mesmo percentual do total. Um rodapé fecha a soma de todos os grupos.
- **De onde vem cada número**: CPU e memória do `kubectl top` (metrics-server), com queda para as requisições declaradas quando o pod não tem métricas; disco é o uso real dos volumes `local-path` medido com `du` em cada VPS (o summary do kubelet reporta o filesystem do nó, não o volume); rede são os contadores acumulados do kubelet (summary API) por pod — não é taxa por segundo.
- **Como o repositório é descoberto**: primeiro o mapa salvo no app; depois o projeto do catálogo cujo Ingress aponta para o namespace (ex.: `portal-cvv.teintinu.com` → `teintinu/cvv-mgp`); por último a imagem com registry explícito, aceitando só donos já conhecidos (ex.: `ghcr.io/teintinu/hazardd` → `teintinu/hazardd`). Sem nenhuma dessas informações o grupo aparece pelo namespace com "repositório não identificado" e um botão **definir** para gravar `owner/projeto`; o mapeamento fica no SQLite e vale para as próximas leituras (dois namespaces com o mesmo repositório são somados).
- O bloco "O que precisa ser otimizado" transforma os números em achados com severidade e um texto de **Como resolver** (disco acima de 80%/90%, memória acima de 80%/90%, carga de CPU acima dos vCPUs, swap em uso, pods sem requests/limits, pods com reinícios ou fora de execução, nó NotReady, nó sem métricas de uso).
- A leitura é **somente leitura**: um script fixo por SSH em cada VPS e `kubectl` no control plane. Nada é instalado, reiniciado ou alterado; o endpoint é `GET /api/cluster/infrastructure`. Leitura que falha não vira zero: a VPS aparece com "sem leitura" e o motivo. A seção atualiza a cada 30 segundos e o app reaproveita a mesma leitura por até 15 segundos.

## Segurança e limitações atuais

- As conexões SSH usam multiplexação e um limite de sessões simultâneas; falhas transitórias de conexão são repetidas automaticamente (o comando só roda depois de conectar, então a repetição é segura). Timeout de comando não é repetido às cegas: o app confere o estado real no servidor antes de decidir.
- Quando um nó fica inacessível, o app testa a porta SSH a partir de outro nó e mostra o resultado no detalhe do nó, distinguindo host fora do ar de bloqueio de rede/porta.
- O monitor SSH usa `BatchMode=yes` e `StrictHostKeyChecking=yes`; nenhuma chave desconhecida/divergente é aceita automaticamente. O primeiro acesso tem confirmação explícita do fingerprint.
- A chave privada SSH do app fica em `/data/ssh/id_ed25519`, com permissões restritas, no volume Docker `kube-node-manager-data`; somente a chave pública é retornada pela API e mostrada no painel. A identidade persiste ao recriar o container, mas apagar o volume apaga a chave e exige autorizar uma nova chave pública nos VPS. Host key checking permanece estrito e a primeira conexão exige confirmação do fingerprint.
- O monitor de SSH executa apenas `true` no host remoto.
- A preparação remota usa comandos fixos e limitados: instala K3s, verifica o serviço e aguarda nós `Ready`; não oferece shell arbitrário. Erros não exibem o token de ingresso.
- As ações por nó ficam no menu **Ações**: diagnóstico, preparação, teste manual de firewall DNS, promoção de worker no inventário a control plane e exclusão local. Promover altera apenas o papel do inventário; não converte o serviço K3s remoto nem migra o control plane.
- O app configura regras UFW Linux para K3s e instala o BIND9 (pacotes, configuração, zonas assinadas e verificações). Ele não cria regras de firewall DNS automaticamente, não configura o firewall de rede do provedor e não configura VPN. O step de firewall DNS entre os VPS apenas testa e registra o resultado. Novas instalações do control plane anunciam `k8s.hoda5.com` como SAN TLS da API; o endpoint não deve ser usado antes da validação dos nameservers.
- O BIND9 é instalado apenas em Ubuntu/Debian com `apt-get`, no host Linux, fora do Kubernetes. Distribuições com BIND anterior a 9.16 são recusadas antes de qualquer alteração de configuração. O app não desativa outros servidores DNS e não altera a delegação do registrador.
- O diagnóstico de sistema é sob demanda e não é persistido como inventário; rode-o novamente para atualizar os dados.
- Erros de DNS, timeout, porta recusada, autenticação, rota, fingerprint e acesso a `known_hosts` recebem mensagens específicas com próximos passos. Detalhes SSH aparecem na linha do nó.
- Cadastro, alteração de papel e exclusão ainda são operações locais do inventário. Alterar o papel não muda o papel real no cluster.
- O catálogo de projetos é editável no painel: **Adicionar projeto** pede identificador, nome, hostname público, repositório Git, branch de publicação (`production` por padrão), caminho do YAML de deploy, autenticação (nenhuma/opcional/obrigatória), porta e descrição. As sondas são fixas em `/health` (liveness) e `/ready` (readiness) para todos os projetos. Hostnames dentro de `hoda5.com`/`teintinu.com` têm DNS automático; domínios externos mostram o registro A/CNAME a criar e validam a resolução. `auth` e `net` são geridos pelo app e ficam somente leitura.
- **Remover projeto** exige digitar o identificador e uma senha de backup: o app gera um `.knmbackup` criptografado (AES-256-GCM + scrypt) com cadastro, DNS e segredos do projeto, baixa o arquivo e só então remove o registro. A senha não é persistida.
- **Operação manual por padrão**: nada é publicado, aplicado ou versionado automaticamente. Deploy de projeto só no **Preparar projeto** (ou pelo script do próprio projeto) e nenhuma operação git sem pedido explícito.
- O wizard do projeto mostra apenas as etapas de preparação (validadas, em execução ou com o “Como resolver”); o roadmap não aparece como etapa. Continuam fora do escopo atual: backups por projeto (além do backup do gerenciador), VPN WireGuard para o endpoint privado, controle de acesso por role e políticas de agendamento de workloads — o [PLAN.md](./PLAN.md) registra essas próximas fases. Já estão implementados: importação/revisão das zonas, edição de registros, instalação e validação do BIND9 primário/secundário com DNSSEC e extração de DS, validação da delegação pública, publicação automática dos projetos com HTTPS, autenticação Keycloak e backup criptografado do gerenciador com restauração offline.
- A SPA ainda não configura WireGuard, regras de firewall do provedor nem contas remotas.
- A API local não tem autenticação: `bun start` publica a porta apenas em loopback no Docker Compose, e o servidor inicia em `127.0.0.1` por padrão (`HOST=0.0.0.0` só é usado dentro do container). Não exponha essa porta na rede local sem uma camada de autenticação.
- O segredo TSIG de transferência de zona fica no SQLite do inventário (volume Docker) e nunca é exibido pela API; apagar o volume exige gerar um novo segredo e reconfigurar os dois nameservers.

## Contrato obrigatório de cada etapa

Toda etapa de preparação (nó, DNS, certificado, projeto) segue sempre a mesma sequência, sem exceção:

1. **Verificar se já está feita** — consulta somente leitura do estado real (SSH, BIND9, cluster, DNS público). Se já está pronto, a etapa é marcada como **Validado** e nada é alterado.
2. **Fazer o que falta** — quando não está pronta, o app executa a alteração necessária. Se for uma etapa manual (hoje só a delegação NS/DS no registrador), o app apresenta o passo a passo completo na tela, com os valores prontos para copiar.
3. **Marcar como feito só depois de verificar de novo** — a etapa é remarcada como **Validado** apenas quando a segunda verificação confirma o estado esperado. Se a confirmação falhar, a etapa permanece não validada, o motivo aparece na tela e a rotina automática repete.

Nenhuma etapa é marcada como concluída por suposição: a marcação sempre vem de uma verificação. O ciclo está implementado em um único lugar (`src/step.ts`, `runVerifiedStep`) e é usado pelas etapas de implantação (cert-manager, Ingress, Keycloak, gerenciador); os convergidores de DNS e de publicação aplicam o mesmo ciclo com verificação antes e depois da ação.

## Vocabulário de estado na interface

Cada etapa mostra **apenas** uma destas três coisas:

- **Validado** — a verificação automática confirmou que a etapa está concluída.
- **Em execução** — o app está executando a etapa agora (progresso visível).
- **Como resolver** — a etapa não está concluída e há instruções concretas: o passo manual completo
  (com valores copiáveis) ou o que fazer caso a automação não avance.

Não existe rótulo "automático", "manual", "pendente" ou "bloqueado" como estado visível: a interface
responde "está validado?" e, quando não está, "o que fazer para resolver". A distinção interno/externo
de quem executa não é informação de status.

## Onde ficam as instruções (regra do projeto)

Instruções e validações **ficam no app**, não em conversa, documento externo ou mensagem de chat:

- Cada etapa da preparação mostra, na própria tela, o que já está feito, o que o app está fazendo sozinho e — quando é manual — o passo a passo exato com os **valores prontos para copiar** (nameservers, IPv4 observados, registros DS).
- O app executa tudo o que pode ser executado (zonas, BIND9, DNSSEC, replicação, registro do projeto, cert-manager, Ingress, deploy, certificado) e valida o que é manual (delegação no registrador) sem exigir clique.
- Qualquer tarefa manual nova só é aceitável se: (1) tiver sido tentada automaticamente quando possível, (2) aparecer no app com instruções completas e dados copiáveis, (3) for verificada automaticamente para o usuário saber que terminou.
- Nada de "faça X no servidor" no chat: se falta um caminho, ele deve ser implementado ou documentado na interface.

### Delegação no registrador em etapas separadas

A parte manual não é um bloco único: cada exigência do registrador é uma etapa própria, com instrução curta e verificação automática independente.

| Etapa | Verificação automática |
|---|---|
| Glue dos nameservers | Consulta o servidor do TLD (`.com`) e confere o endereço devolvido para `ns1/ns2.hoda5.com` com o IPv4 observado de cada VPS. |
| Nameservers do domínio | Consulta os NS públicos e exige que apontem apenas para os dois nameservers do projeto. |
| DS publicado (DNSSEC) | Compara o DS público (chave + digest) com a chave atual do primário; DS antigo ou ausente mantém a etapa aberta. |

Cada etapa mostra no máximo os seus próprios valores para copiar, e a conclusão é sempre da verificação — nunca de uma confirmação digitada pelo usuário.

## Publicação automática dos projetos

O app valida e publica os projetos sem intervenção manual: a cada 2 minutos, ao iniciar e ao abrir o wizard de um projeto ele:

1. **Confere o control plane** — verifica qual nó realmente executa o serviço `k3s` e corrige o inventário se o papel estiver trocado.
2. **Valida o DNS público** — delegação NS das duas zonas, DS publicado, serial do SOA replicado entre ns1/ns2, assinatura DNSSEC e resolução de `net.teintinu.com` e `auth.hoda5.com`.
3. **Reconcilia o registro do projeto** a partir do status do Ingress (múltiplos A, com serial negociado e rollback).
4. **Aplica no cluster**: cert-manager, `ClusterIssuer` Let's Encrypt (HTTP-01 pelo Traefik), namespace, segredos, aplicação e Ingress com TLS.
5. **Confirma certificado, HTTPS e as sondas `/health` e `/ready`** (HTTP externo) e registra cada checagem no painel.

Os registros A de `net.teintinu.com` e `auth.hoda5.com` são criados/atualizados pelo app a partir do Ingress do projeto (nunca é preciso criar o registro à mão).

### Deploy sem downtime e sondas obrigatórias

Todo projeto publicado tem **duas rotas obrigatórias** no hostname público:

| Rota | Papel | Origem |
|---|---|---|
| `/health` | liveness (o processo está vivo) | rota nativa do gerenciador; no Keycloak, a porta de management `9000` |
| `/ready` | readiness (pode receber tráfego) | rota nativa do gerenciador; no Keycloak, `/health/ready` reescrito pelo Traefik |

As duas rotas não passam pelo login OIDC nem pelo redirecionamento HTTPS (o kubelet consulta o pod diretamente) e respondem `Cache-Control: no-store`. O contrato está fixo no catálogo: o health check de todo projeto é sempre `/health`; não há campo livre para divergir.

O deploy nunca derruba a versão que está no ar:

- as Deployments usam `RollingUpdate` com `maxUnavailable: 0` e `maxSurge: 1` (nunca `Recreate`);
- `startupProbe`, `livenessProbe` e `readinessProbe` usam `/health` e `/ready` (no Keycloak, `/health/started`, `/health/live` e `/health/ready`);
- o pod novo só entra no Service quando `/ready` responde 200; o pod antigo continua atendendo e só é encerrado depois disso;
- `preStop` drena as conexões antes do SIGTERM e o app marca `/ready` como 503 ao encerrar;
- cada Deployment carrega a anotação `kube-node-manager.io/deploy-spec`. Quando o manifesto muda (por exemplo, de `Recreate` para rolling update), a verificação deixa de considerá-lo "já validado" e reaplica com zero downtime;
- a verificação final só marca o projeto como **Publicado** quando `/health` e `/ready` respondem 200 externamente. Se o certificado já saiu mas a sonda ainda não, o estado é `Aguardando saúde` e o app continua verificando — a versão antiga permanece no ar.

No Keycloak, `KC_METRICS_ENABLED=true` habilita a checagem de banco dentro de `/health/ready`, então o Postgres precisa estar acessível para o pod novo receber tráfego.

### Autenticação e segurança

- **Gerenciador publicado (`net.teintinu.com`)**: o app cria o client OIDC `net-teintinu-manager` no Keycloak, aplica as variáveis no deployment e exige login. A API responde `401` sem sessão e as páginas redirecionam para o Keycloak. Só o e-mail autorizado (`josefernandotolentino@gmail.com` por padrão, configurável em `manager-allowed-emails`) entra. O app publicado usa a mesma sessão para o painel e para a API.
- **Automação do Keycloak**: para não depender do MFA do usuário humano, o app cria a conta de serviço `knm-automation` (client credentials) com as roles `manage-realm`, `manage-clients`, `manage-users` e `view-users`. O segredo fica no inventário local.
- **Endurecimento do realm master**: cadastro público desativado, proteção contra brute force, política de senha (12+ com maiúscula, minúscula, dígito e símbolo) e MFA (TOTP) exigida para a conta autorizada. O app aplica e verifica sozinho na publicação do projeto `auth`. O nome exibido no aplicativo autenticador segue o endereço público do Keycloak (`auth.hoda5.com`) e pode ser trocado com `KUBE_NODE_MANAGER_KEYCLOAK_DISPLAY_NAME`.
- **SMTP**: a recuperação de senha depende de SMTP. O wizard mostra a etapa manual com os valores do Gmail (host `smtp.gmail.com`, porta `587`, Enable StartTLS, `From` = `Username` = e-mail, `Reply to`/`Envelope from` em branco) e uma senha de app; o app lê a configuração do realm e valida automaticamente.
- **Respostas HTTP**: todos os responses levam `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy` e, em HTTPS, `Strict-Transport-Security`. O app local em `127.0.0.1` continua sem login (autenticação só é ativada quando as variáveis OIDC estão definidas no deployment).

### Operação com o manager publicado

Depois de migrar o inventário para o `net.teintinu.com` (banco SQLite + identidade SSH no PVC `manager-data`), o manager publicado passa a executar os schedulers (DNS, BIND9, firewall, publicação). O app local fica como console e console de build:

```bash
# .env do app local
KUBE_NODE_MANAGER_DISABLE_SCHEDULERS=1
```

Com esse valor o app local não inicia schedulers periódicos, mas o wizard continua validando sob demanda ao abrir **Preparar projeto** (e o build da imagem do manager continua funcionando). Não rode os dois com schedulers ativos ao mesmo tempo para evitar duas convergências concorrentes.

Primeiro acesso ao `net.teintinu.com`: use o e-mail `josefernandotolentino@gmail.com` (conta `admin` do Keycloak) e a senha mostrada em **Acesso ao Keycloak** no app local. O Keycloak vai exigir a configuração de TOTP (aplicativo autenticador) no primeiro login por causa do MFA obrigatório. O SMTP para recuperação de senha é a etapa manual `keycloak-smtp` do wizard do `auth`.

Estados exibidos no wizard: `Aguardando o registrador`, `Aguardando DNS`, `Implantando`, `Aguardando certificado`, `Aguardando as sondas /health e /ready`, `Publicado` e `Nova tentativa automática`. Nada precisa ser clicado; falhas entram em nova tentativa (2 min, com backoff de 5 min após 2 falhas) e cada rodada tem limite de 20 minutos para nunca bloquear a próxima.

O único passo externo que o app **não** consegue fazer sozinho é alterar a delegação NS e publicar o DS no registrador (Name.com). Enquanto isso não é feito, o projeto correspondente fica em `Aguardando o registrador` com o motivo exato.

### Imagem do gerenciador (projeto `net`)

Ao abrir **Preparar projeto** do `net`, o app constrói a imagem `kube-node-manager:runtime` com o código atual, importa no containerd do control plane por SSH e reinicia o deployment do gerenciador com rolling update (a versão antiga continua respondendo até o pod novo passar em `/ready`) — sem `docker save` manual e sem upload. O wizard mostra `Em execução`, `Validado` ou `Como resolver` para cada etapa do build (construir, importar, confirmar a tag e reiniciar).

O app consulta a arquitetura do control plane (`uname -m`), constrói com `--platform` correspondente (por exemplo, `linux/amd64` num Mac Apple Silicon) e salva com `docker save --platform`, evitando o erro `no match for platform` no cluster. O tar compactado é validado antes do envio (um build truncado falha em segundos, não depois do upload) e vai em gzip, ~4× menor. Se a imagem gerada for idêntica à última importada com sucesso, o envio é ignorado e o wizard mostra a etapa como `Validado`; uma mudança real de código gera um envio novo. O tempo do primeiro envio depende do uplink (a imagem compactada tem ~160 MB).

Para isso o app local precisa de três coisas, já configuradas no `compose.yaml`:

- `docker` (CLI + buildx) na imagem de runtime;
- o repositório montado em `/workspace` como contexto de build;
- o socket do Docker do host montado em `/var/run/docker.sock` e o grupo do socket liberado (`group_add`).

Em Linux, informe no `.env` o grupo do socket antes de subir o compose:

```bash
echo "DOCKER_GID=$(stat -c '%g' /var/run/docker.sock)" >> .env
docker compose up --build -d
```

No macOS com Docker Desktop o socket pertence ao grupo `root`, que é o padrão de `DOCKER_GID`. O manager **publicado dentro do cluster** não tem Docker nem código-fonte: nele o build automático fica como `Como resolver` e a publicação reaproveita a imagem já importada.

## Backup e restauração

O botão **Backup** gera um arquivo `.knmbackup` criptografado com AES-256-GCM e chave derivada da senha por scrypt (N=32768, r=8, p=1). O conteúdo inclui o banco SQLite do inventário (nós, zonas importadas, estado do BIND9, confirmações de glue e delegação), a chave SSH privada do app e o `known_hosts`. O segredo TSIG de transferência está dentro do banco e acompanha o backup. A senha não é armazenada em lugar nenhum e precisa ter pelo menos 12 caracteres; sem ela o arquivo não pode ser aberto.

Restaure com o app parado (o banco não pode estar aberto):

```bash
docker compose stop app
docker compose run --rm -e KUBE_NODE_MANAGER_BACKUP_PASSWORD='a-senha-do-backup' \
  -v "$PWD:/backup" app bun run scripts/restore.ts /backup/kube-node-manager-<data>.knmbackup
docker compose up -d
```

Alternativamente, copie o arquivo para o volume e execute `docker compose exec app bun run scripts/restore.ts /data/<arquivo>.knmbackup` com `KUBE_NODE_MANAGER_BACKUP_PASSWORD` definido na sessão. A restauração grava banco e chave SSH com permissão `0600`, substitui os arquivos de forma atômica e informa quais arquivos foram restaurados. O painel mostra a data do último backup no requisito **Backup criptografado do gerenciador**.

## Dados locais e desenvolvimento

Inventário e `known_hosts` ficam no volume Docker `kube-node-manager-data`, montado em `/data`.

```bash
bun install
bun run build
bun run test
bun run typecheck
```

O [plano de implementação](./PLAN.md) registra as próximas fases, incluindo descoberta SSH, WireGuard e instalação Kubernetes.

## TODO: associacao, ecovila, portalcvv
