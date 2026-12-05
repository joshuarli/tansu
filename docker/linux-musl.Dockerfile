FROM ghcr.io/joshuarli/musl-toolchain@sha256:5f6f992eb3c671fde7f41bdd93b07da10ba96bb5a476d99544ad21d6f0dfe9f7 AS rust
FROM oci.17166969.xyz/fleet/alpine@sha256:2d75a80170d9754876d0afe00242df944d95f78d69098c39b1651fcb5aa789c4 AS build
ADD --checksum=sha256:720a05ea4b6dbac75d19bb8fd9540e5083a429f0023aeb2bb08f19f97a1eb8dd https://mirror.17166969.xyz/current/alpine/keys/stuff-078fd572.rsa.pub /etc/apk/keys/stuff-078fd572.rsa.pub
COPY --from=oci.17166969.xyz/owned-tools@sha256:17b15658eaa48a259182d74f7b3cef5269a3f706f88a29ac07ce511db32ede1e /opt/laputa/cpython /opt/laputa/cpython

ARG TARGET=x86_64-unknown-linux-musl
ARG TARGETARCH
ARG CARGO_PROFILE=release
ARG LLVM_RELEASE=llvm-musl-23.1.5-c4f9b08
ARG LLVM_VERSION=23.1.5
ARG LLVM_X86_64_SHA256=8039dfa9e5b2ee53b04c1dcf94d65bd76c27842b0d4128c5a7bc6ba21d345fec
ARG LLVM_AARCH64_SHA256=7055513530fc60361e29d01d5c849d356b25e9e38124811a420970941dd32979

RUN apk add --no-cache --repository=https://mirror.17166969.xyz/current/alpine/v3.24/main --repository=https://mirror.17166969.xyz/current/alpine/v3.24/community \
  ca-certificates-bundle=20261020-r0 \
  curl=8.23.0-r0 \
  libgcc=15.2.0-r5 \
  file=5.47-r2 \
  musl-dev=1.2.6-r3 \
  tar=1.35-r5 \
  xz=5.8.4-r0

RUN case "$TARGETARCH" in \
        amd64) arch=x86_64; sum="$LLVM_X86_64_SHA256" ;; \
        arm64) arch=aarch64; sum="$LLVM_AARCH64_SHA256" ;; \
        *) echo "unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
    esac \
    && name="clang+llvm-${LLVM_VERSION}-${arch}-linux-musl" \
    && curl -fsSL -o /tmp/llvm.tar.xz "https://github.com/laputa-systems/llvm-prebuilt-musl/releases/download/${LLVM_RELEASE}/${name}.tar.xz" \
    && echo "$sum  /tmp/llvm.tar.xz" | sha256sum -c - \
    && tar -xf /tmp/llvm.tar.xz -C /opt \
    && ln -s "/opt/${name}" /opt/llvm \
    && rm /tmp/llvm.tar.xz \
    && ln -s libgcc_s.so.1 /usr/lib/libgcc_s.so

COPY --from=rust /root/.rustup /root/.rustup
COPY --from=rust /root/.cargo/bin /root/.cargo/bin

ENV PATH="/root/.cargo/bin:/opt/llvm/bin:${PATH}" \
  CC=clang \
  AR=llvm-ar \
  SQLITE3_STATIC=1 \
  SQLITE3_LIB_DIR=/opt/tansu-sqlite/lib \
  SQLITE3_INCLUDE_DIR=/opt/tansu-sqlite/include \
  LIBSQLITE3_SYS_USE_PKG_CONFIG=0

COPY .cargo/config.toml /root/.cargo/config.toml
RUN printf '#!/bin/sh\nexec clang --target=%s -fuse-ld=lld -static "$@"\n' "${TARGET}" > /usr/local/bin/tansu-clang \
  && chmod 0755 /usr/local/bin/tansu-clang \
  && mkdir -p /root/.cargo \
  && printf '[target."%s"]\nlinker = "/usr/local/bin/tansu-clang"\nrustflags = ["-C", "target-feature=+crt-static"]\n' "${TARGET}" >> /root/.cargo/config.toml

WORKDIR /work

COPY rust-toolchain.toml Cargo.toml Cargo.lock ./
COPY build.rs ./build.rs
COPY src ./src
COPY crates ./crates
COPY vendor ./vendor
COPY scripts ./scripts
COPY web/dist ./web/dist

RUN rustup target add "${TARGET}"
RUN PATH="/opt/laputa/cpython/bin:$PATH" CC=/usr/local/bin/tansu-clang scripts/build-sqlite-static.sh /opt/tansu-sqlite
RUN if [ "${CARGO_PROFILE}" = "release" ]; then \
    cargo build --locked --release --target "${TARGET}" --bin tansu; \
  else \
    cargo build --locked --target "${TARGET}" --bin tansu; \
  fi
RUN set -eu; \
  if [ "${CARGO_PROFILE}" = "release" ]; then bin="target/${TARGET}/release/tansu"; else bin="target/${TARGET}/debug/tansu"; fi; \
  dynamic_section="$(llvm-readelf -d "$bin")" || exit 1; \
  printf '%s\n' "$dynamic_section"; \
  if printf '%s\n' "$dynamic_section" | grep NEEDED; then exit 1; fi; \
  if [ "${CARGO_PROFILE}" = "release" ]; then llvm-strip "$bin"; fi; \
  mkdir -p /out && cp "$bin" /out/tansu

FROM scratch AS artifact
COPY --from=build /out/tansu /tansu
