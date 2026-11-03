export interface UserFacingError {
  code: string;
  message: string;
  recovery: string;
  status: number;
}

export function explainSshFailure(detail: string): UserFacingError {
  const value = detail.trim();

  if (/SSH_IDENTITY_NOT_GENERATED/i.test(value)) {
    return {
      code: "SSH_IDENTITY_NOT_GENERATED",
      message: "A chave SSH própria do app ainda não foi gerada.",
      recovery: "Abra Configurar acesso SSH, gere a chave pública e instale-a nas authorized_keys de cada VPS.",
      status: 409,
    };
  }
  if (/getaddrinfo|could not resolve|name or service not known|nodename nor servname/i.test(value)) {
    return {
      code: "SSH_DNS_LOOKUP_FAILED",
      message: "O hostname não foi encontrado no DNS.",
      recovery: "Confira o hostname e os registros DNS e tente novamente.",
      status: 502,
    };
  }
  if (/host key.*mudou|fingerprint SSH mudou/i.test(value)) {
    return {
      code: "SSH_HOST_KEY_CHANGED_DURING_CONFIRMATION",
      message: "O fingerprint SSH mudou durante a confirmação.",
      recovery: "Nenhuma chave foi gravada. Confira novamente o fingerprint no painel do provedor e tente o cadastro outra vez.",
      status: 409,
    };
  }
  if (/known_hosts/i.test(value)) {
    return {
      code: "SSH_KNOWN_HOSTS_ERROR",
      message: "Não foi possível consultar ou atualizar o arquivo known_hosts.",
      recovery: "Confira se o volume /data está montado e se o container pode acessar /data/ssh/known_hosts. Nenhuma chave foi confiada automaticamente.",
      status: 500,
    };
  }
  if (/Não foi possível gerar a chave SSH|ssh-keygen terminou/i.test(value)) {
    return {
      code: "SSH_KEY_GENERATION_FAILED",
      message: "Não foi possível gerar a identidade SSH do app.",
      recovery: "Confira se o volume /data está gravável e se OpenSSH está instalado no container; a chave existente não foi sobrescrita.",
      status: 500,
    };
  }
  if (/O comando excedeu o tempo de espera no servidor|operation timed out/i.test(value)) {
    return {
      code: "SSH_COMMAND_TIMEOUT",
      message: "O comando demorou mais que o tempo limite no servidor.",
      recovery: "A conexão SSH estava funcionando: o servidor é que não concluiu a tarefa no prazo. O app verifica o estado real e repete automaticamente; se persistir, veja o estado do serviço indicado na etapa.",
      status: 504,
    };
  }
  if (/connection timed out|timeout aguardando ssh|timed out|banner exchange|kex_exchange_identification|connection reset|connection closed by remote host/i.test(value)) {
    return {
      code: "SSH_CONNECTION_TIMEOUT",
      message: "A conexão SSH não completou.",
      recovery: "O app já tentou novamente automaticamente. Se o problema continuar, verifique na tabela de nós o estado SSH do VPS: ele indica se o host está fora do ar, se a porta responde e se o firewall libera o acesso.",
      status: 504,
    };
  }
  if (/connection refused/i.test(value)) {
    return {
      code: "SSH_CONNECTION_REFUSED",
      message: "O servidor recusou a conexão SSH.",
      recovery: "Confira a porta SSH e se o serviço SSH está ativo no VPS.",
      status: 502,
    };
  }
  if (/permission denied|authentication failed|no supported authentication methods/i.test(value)) {
    return {
      code: "SSH_AUTHENTICATION_FAILED",
      message: "A autenticação SSH falhou.",
      recovery: "Confira o usuário e se a chave pública do app está autorizada em ~/.ssh/authorized_keys no VPS.",
      status: 502,
    };
  }
  if (/host key verification failed|remote host identification has changed|host key.*changed/i.test(value)) {
    return {
      code: "SSH_HOST_KEY_MISMATCH",
      message: "A identidade SSH do servidor não corresponde à chave confiada.",
      recovery: "Não aceite a alteração automaticamente. Confira o fingerprint no painel do provedor; se o VPS foi reinstalado, remova manualmente a entrada antiga de known_hosts.",
      status: 409,
    };
  }
  if (/no route to host|network is unreachable/i.test(value)) {
    return {
      code: "SSH_NETWORK_UNREACHABLE",
      message: "Não há rota de rede até o VPS.",
      recovery: "Confira o endereço, o estado do VPS, o firewall e a conectividade de rede.",
      status: 502,
    };
  }
  if (/spawn (ssh-keyscan|ssh-keygen).*ENOENT|command not found|not found|não foi possível executar ssh-keyscan/i.test(value)) {
    return {
      code: "SSH_TOOL_UNAVAILABLE",
      message: "Não foi possível executar uma ferramenta SSH no container.",
      recovery: "Reinicie com bun start para reconstruir o container e confirme que OpenSSH está instalado.",
      status: 500,
    };
  }
  if (/spawn ssh.*ENOENT|não foi possível iniciar SSH/i.test(value)) {
    return {
      code: "SSH_TOOL_UNAVAILABLE",
      message: "O cliente OpenSSH não está disponível no container.",
      recovery: "Execute bun start para reconstruir o container e confirme que OpenSSH está instalado.",
      status: 500,
    };
  }
  if (/acesso root ou sudo sem interação/i.test(value)) {
    return {
      code: "SSH_PRIVILEGE_REQUIRED",
      message: "O usuário SSH não tem acesso administrativo não interativo.",
      recovery: "Use root ou configure sudo sem interação para as etapas de instalação.",
      status: 403,
    };
  }
  if (/nenhuma host key SSH válida/i.test(value)) {
    return {
      code: "SSH_HOST_KEY_NOT_AVAILABLE",
      message: "Não foi possível obter uma host key SSH válida.",
      recovery: "Confira se o hostname resolve para o VPS e se a porta SSH está acessível.",
      status: 502,
    };
  }
  return {
    code: "REQUEST_FAILED",
    message: value || "Não foi possível completar a operação.",
    recovery: "Confira os dados informados e tente novamente. Se o erro persistir, consulte os logs do container.",
    status: 400,
  };
}

export function explainSshStatus(detail: string): string {
  const error = explainSshFailure(detail);
  return `${error.message} ${error.recovery}`;
}
