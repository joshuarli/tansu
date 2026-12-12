FROM oci.17166969.xyz/fleet/alpine@sha256:2d75a80170d9754876d0afe00242df944d95f78d69098c39b1651fcb5aa789c4 AS node
ADD --checksum=sha256:720a05ea4b6dbac75d19bb8fd9540e5083a429f0023aeb2bb08f19f97a1eb8dd https://mirror.17166969.xyz/current/alpine/keys/stuff-078fd572.rsa.pub /etc/apk/keys/stuff-078fd572.rsa.pub
ARG NODE_VERSION
ARG PNPM_VERSION
RUN NODE_VERSION="${NODE_VERSION:-}" \
  && apk add --no-cache --repository=https://mirror.17166969.xyz/current/alpine/v3.24/main --repository=https://mirror.17166969.xyz/current/alpine/v3.24/community ca-certificates-bundle=20261020-r0 curl=8.23.0-r0 libgcc=15.2.0-r5 tar=1.35-r5 xz=5.8.5-r0 \
  && curl --proto '=https' --tlsv1.2 -fsSL \
    "https://github.com/laputa-systems/node-build/releases/download/release-0d7ecf8ade21af425f7a2c76b8edf74433f75d33/node-${NODE_VERSION}-x86_64-unknown-linux-musl.tar.xz" \
    -o /tmp/node.tar.xz \
  && echo 'c05f4617182ab56c699da60e8c633d75427ab73fe9f1c2ad7c1b0a06f05c8537  /tmp/node.tar.xz' | sha256sum -c - \
  && tar -xJf /tmp/node.tar.xz -C /opt \
  && rm /tmp/node.tar.xz

RUN curl --proto '=https' --tlsv1.2 -fsSL \
    "https://github.com/pnpm/pnpm/releases/download/v${PNPM_VERSION}/pnpm-linux-x64.tar.gz" \
    -o /tmp/pnpm.tar.gz \
  && echo "84c4773bcf4a217f4083cd7b2a91e4cee6103cf42426c1282ef37d308f55a410  /tmp/pnpm.tar.gz" | sha256sum -c - \
  && tar -xzf /tmp/pnpm.tar.gz -C /usr/local/bin pnpm \
  && chmod 0755 /usr/local/bin/pnpm \
  && rm /tmp/pnpm.tar.gz

RUN NODE_VERSION="${NODE_VERSION:-}"; \
  set -eu; \
  node_version="$(/opt/node/bin/node --version)"; \
  test "$node_version" = "v${NODE_VERSION}"

FROM mcr.microsoft.com/playwright:v1.65.0-noble@sha256:9beb546099e11f52d62e505537914870e01a67e0e6b00ae41da4775324e73dbe

COPY --from=node /lib/libc.musl-x86_64.so.1 /lib/libc.musl-x86_64.so.1
RUN ln -s libc.musl-x86_64.so.1 /lib/ld-musl-x86_64.so.1 \
  && ln -s libc.musl-x86_64.so.1 /lib/libc.so
COPY --from=node /usr/lib/libgcc_s.so.1 /opt/laputa/musl/libgcc_s.so.1
RUN printf '/opt/laputa/musl:/lib:/usr/local/lib:/usr/lib\n' > /etc/ld-musl-x86_64.path
COPY --from=node /opt/node/bin/node /usr/local/bin/node
COPY --from=node /usr/local/bin/pnpm /usr/local/bin/pnpm
ARG NODE_VERSION
RUN NODE_VERSION="${NODE_VERSION:-}"; \
  set -eu; \
  node_version="$(node --version)"; \
  test "$node_version" = "v${NODE_VERSION}" \
  && pnpm --version

WORKDIR /work
