FROM ghcr.io/joshuarli/musl-toolchain@sha256:f088acc11e8573ebee6a0b15c151c1f172ad5dfe902eea0d821830048035b8dd AS rust
FROM oci.17166969.xyz/fleet/alpine@sha256:18e8d8bac0133eb0e38c6c29bf0ec278fab454b3af55de7326ef5b7afbddb793
COPY --from=oci.17166969.xyz/owned-tools@sha256:be78618c72ffc8bba93ab4cab1ed965372d6a58050f749af1258f486513c2021 /opt/laputa /opt/laputa
ENV PATH=$PATH:/opt/laputa/bin

ARG TARGET=x86_64-unknown-linux-musl
ARG TARGETARCH
ARG LLVM_RELEASE=llvm-musl-23.1.5-c4f9b08
ARG LLVM_VERSION=23.1.5
ARG LLVM_X86_64_SHA256=8039dfa9e5b2ee53b04c1dcf94d65bd76c27842b0d4128c5a7bc6ba21d345fec
ARG LLVM_AARCH64_SHA256=7055513530fc60361e29d01d5c849d356b25e9e38124811a420970941dd32979

RUN apk add --no-cache \
  aws-lc=5.0.0-r3 \
  ca-certificates-bundle=20261020-r0 \
  curl=8.23.0-r0 \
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

RUN printf '#!/bin/sh\nexec clang --target=%s -fuse-ld=lld -static "$@"\n' "${TARGET}" > /usr/local/bin/tansu-clang \
  && chmod 0755 /usr/local/bin/tansu-clang \
  && mkdir -p /root/.cargo \
  && printf '[target."%s"]\nlinker = "/usr/local/bin/tansu-clang"\nrustflags = ["-C", "target-feature=+crt-static"]\n' "${TARGET}" > /root/.cargo/config.toml

COPY rust-toolchain.toml /tmp/toolchain/rust-toolchain.toml
RUN cd /tmp/toolchain && rustup show active-toolchain && rustup target add "${TARGET}"

COPY scripts/build-sqlite-static.sh scripts/sha3-file.py /tmp/
RUN PATH="/opt/laputa/cpython/bin:$PATH" CC=/usr/local/bin/tansu-clang sh /tmp/build-sqlite-static.sh /opt/tansu-sqlite

WORKDIR /work
