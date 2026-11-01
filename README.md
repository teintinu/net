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

O painel inicial lista os nós por hostname (identificador único), usuário SSH, papel, estado SSH e estado Kubernetes. A conexão não repete o hostname numa coluna separada. O estado SSH distingue `Online`, `Não configurado` e `Offline`; Kubernetes só é considerado conhecido quando uma consulta `kubectl` válida informa o estado, incluindo para workers cuja própria autenticação SSH ainda não foi configurada.

- Adicionar nó solicita hostname DNS, usuário SSH e porta. IP não é aceito e o hostname é a identidade e o nome do nó. O primeiro nó vira control plane no inventário; o inventário anterior é migrado sem a coluna de nome duplicada.
- **Acesso SSH** gera uma chave Ed25519 exclusiva do app dentro do container. Autorize a chave pública no usuário SSH de cada VPS antes de testar a conexão; se ainda não estiver autorizada ao preparar o nó, o wizard a exibe e aguarda até detectar o acesso. A chave privada não é exibida nem copiada do computador host.
- Na primeira conexão, o app mostra o fingerprint SSH. Confira-o por um canal confiável antes de confirmar. A chave é gravada no `known_hosts` persistente do container somente após aprovação.
- Definir outro control plane rebaixa o papel local do anterior para worker. Isso não migra o control plane remoto.
- **Preparar nó** abre um wizard que começa a validação e a preparação automaticamente. O app verifica cada etapa e segue sem pedir confirmação entre elas; etapas já íntegras são puladas. Se a chave SSH ainda não estiver autorizada, o wizard mostra a chave pública, aguarda a ação manual e verifica o acesso periodicamente, retomando sozinho quando funcionar. Se a identidade SSH do app ainda não existir, gere-a no próprio wizard; a preparação começa automaticamente após a geração. Problemas que não possam ser resolvidos automaticamente interrompem o fluxo e mostram orientação. Ao concluir todas as etapas, o wizard para e apresenta o resultado.
- No acompanhamento do wizard, etapas concluídas ou puladas aparecem como **Validado**, com indicador verde. Etapas em andamento, com falha ou pendentes têm estados visuais distintos.
- No primeiro nó, a preparação cria um cluster de nó único, e o control plane pode executar workloads. Nos próximos nós, a preparação lê o token de ingresso do control plane por SSH e o transmite ao worker sem exibi-lo nem persistí-lo pelo app.
- A preparação exige host key SSH já confiada, root ou `sudo` sem interação e acesso de saída HTTPS ao instalador oficial do K3s. Configura UFW no Linux: autoriza primeiro a porta SSH cadastrada, instala UFW por `apt-get` se necessário e o ativa sem mudar as políticas padrão existentes. Se UFW estava inativo, serviços de entrada sem regra própria podem deixar de ser acessíveis.
- Para o primeiro control plane, libera os CIDRs internos K3s de pods e serviços (`10.42.0.0/16` e `10.43.0.0/16`), sem abrir as portas de cluster para a Internet. Ao ingressar workers, libera TCP 6443 apenas para IPs resolvidos dos nós cadastrados e UDP 8472 entre esses nós. Regras de origem são adicionadas, não removidas automaticamente; se IPs DNS mudarem, regras antigas poderão precisar de limpeza manual.
- A configuração abrange somente UFW em Ubuntu/Debian. Não desativa firewalld nem altera o firewall de rede/provedor da Hostinger. Se o sistema usa firewalld ou não tem `apt-get`, a preparação para e explica a limitação. A preparação instala pacotes/serviços no VPS e não tem ação automática de rollback.
- Excluir remove apenas o cadastro local. Não desliga/formata o VPS, não remove o nó do Kubernetes e não altera DNS. O control plane não pode ser removido enquanto houver outros nós sem substituição.
- O estado atualiza automaticamente a cada 30 segundos ou pelo botão Atualizar.

## Segurança e limitações atuais

- O monitor SSH usa `BatchMode=yes` e `StrictHostKeyChecking=yes`; nenhuma chave desconhecida/divergente é aceita automaticamente. O primeiro acesso tem confirmação explícita do fingerprint.
- A chave privada SSH do app fica em `/data/ssh/id_ed25519`, com permissões restritas, no volume Docker `kube-node-manager-data`; somente a chave pública é retornada pela API e mostrada no painel. A identidade persiste ao recriar o container, mas apagar o volume apaga a chave e exige autorizar uma nova chave pública nos VPS. Host key checking permanece estrito e a primeira conexão exige confirmação do fingerprint.
- O monitor de SSH executa apenas `true` no host remoto.
- A preparação remota usa comandos fixos e limitados: instala K3s, verifica o serviço e aguarda nós `Ready`; não oferece shell arbitrário. Erros não exibem o token de ingresso.
- O app configura regras UFW Linux para K3s, mas não configura o firewall de rede do provedor nem VPN. O servidor anuncia a API pelo hostname cadastrado.
- Erros de DNS, timeout, porta recusada, autenticação, rota, fingerprint e acesso a `known_hosts` recebem mensagens específicas com próximos passos. Detalhes SSH aparecem na linha do nó.
- Cadastro, alteração de papel e exclusão ainda são operações locais do inventário. Alterar o papel não muda o papel real no cluster.
- A SPA ainda não configura WireGuard, DNS, regras de firewall nem contas remotas.

## Dados locais e desenvolvimento

Inventário e `known_hosts` ficam no volume Docker `kube-node-manager-data`, montado em `/data`.

```bash
bun install
bun run build
bun run test
bun run typecheck
```

O [plano de implementação](./PLAN.md) registra as próximas fases, incluindo descoberta SSH, WireGuard e instalação Kubernetes.
