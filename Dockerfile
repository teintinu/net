FROM oven/bun:1.3.4-debian AS build

WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build

FROM oven/bun:1.3.4-debian AS runtime
ARG TARGETARCH
ARG KUBECTL_VERSION=v1.34.0
ARG DOCKER_CLI_VERSION=29.9.2
ARG BUILDX_VERSION=0.38.2
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl openssh-client wireguard-tools \
  && rm -rf /var/lib/apt/lists/* \
  && curl -fsSLo /usr/local/bin/kubectl "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${TARGETARCH}/kubectl" \
  && curl -fsSLo /tmp/kubectl.sha256 "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${TARGETARCH}/kubectl.sha256" \
  && echo "$(cat /tmp/kubectl.sha256)  /usr/local/bin/kubectl" | sha256sum --check \
  && chmod 0755 /usr/local/bin/kubectl \
  && rm /tmp/kubectl.sha256

# CLI + buildx para o app local reconstruir a própria imagem via socket do host.
RUN set -eux; \
  case "${TARGETARCH}" in \
    amd64) docker_arch=x86_64; docker_sha256=9ac225999fd5e863f7694c728ef23d480616b1e5639328fa309befd4243d69eb; buildx_sha256=7992ec09413b80ff57ba4e081f56fc833d7bac1d5e71143c6c809e7e6065f6d6 ;; \
    arm64) docker_arch=aarch64; docker_sha256=873b3e0207857c3b2f28392fb922f3ea6efe37620c16d4d4aaf2fef409c90b73; buildx_sha256=46c0f334772de3cb0b341cc415caf7339fb5cfc8b8438ebcb5a10e7f23800d36 ;; \
    *) echo "TARGETARCH não suportado: ${TARGETARCH}" >&2; exit 1 ;; \
  esac; \
  curl -fsSLo /tmp/docker.tgz "https://download.docker.com/linux/static/stable/${docker_arch}/docker-${DOCKER_CLI_VERSION}.tgz"; \
  echo "${docker_sha256}  /tmp/docker.tgz" | sha256sum --check; \
  tar -xzf /tmp/docker.tgz -C /tmp docker/docker; \
  install -m 0755 /tmp/docker/docker /usr/local/bin/docker; \
  mkdir -p /usr/local/lib/docker/cli-plugins; \
  curl -fsSLo /usr/local/lib/docker/cli-plugins/docker-buildx "https://github.com/docker/buildx/releases/download/v${BUILDX_VERSION}/buildx-v${BUILDX_VERSION}.linux-${TARGETARCH}"; \
  echo "${buildx_sha256}  /usr/local/lib/docker/cli-plugins/docker-buildx" | sha256sum --check; \
  chmod 0755 /usr/local/lib/docker/cli-plugins/docker-buildx; \
  rm -rf /tmp/docker.tgz /tmp/docker

WORKDIR /app
COPY --from=build --chown=bun:bun /app/index.ts ./index.ts
COPY --from=build --chown=bun:bun /app/src ./src
COPY --from=build --chown=bun:bun /app/public ./public
RUN mkdir -p /data/ssh && chown -R bun:bun /data
ENV HOST=0.0.0.0 \
  PORT=17777 \
  XDG_STATE_HOME=/data \
  KUBE_NODE_MANAGER_KNOWN_HOSTS=/data/ssh/known_hosts \
  KUBE_NODE_MANAGER_SSH_IDENTITY=/data/ssh/id_ed25519
USER bun
EXPOSE 17777
CMD ["bun", "run", "index.ts"]
