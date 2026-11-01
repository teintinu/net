FROM oven/bun:1.3.4-debian AS build

WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build

FROM oven/bun:1.3.4-debian AS runtime
ARG TARGETARCH
ARG KUBECTL_VERSION=v1.34.0
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl openssh-client wireguard-tools \
  && rm -rf /var/lib/apt/lists/* \
  && curl -fsSLo /usr/local/bin/kubectl "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${TARGETARCH}/kubectl" \
  && curl -fsSLo /tmp/kubectl.sha256 "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${TARGETARCH}/kubectl.sha256" \
  && echo "$(cat /tmp/kubectl.sha256)  /usr/local/bin/kubectl" | sha256sum --check \
  && chmod 0755 /usr/local/bin/kubectl \
  && rm /tmp/kubectl.sha256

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
