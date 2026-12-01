FROM alpine:3.24.2@sha256:294b683cb724975bec92580e1e685676bd4b50bda910ddb8c51d4cabeaec77e6
COPY --from=oci.17166969.xyz/owned-tools@sha256:1a023331b62335ec0929d75f884501d4dd67c6a5f50e75dc731acfdacd75cdfe /opt/laputa /opt/laputa
ENV PATH=$PATH:/opt/laputa/bin

ARG TARGET=x86_64-unknown-linux-musl
ARG TARGETARCH
ARG RUSTUP_VERSION=1.29.1
ARG RUSTUP_X86_64_SHA256=331228566cc931f32cd684f9bebc5956a5e5d7394c8d5de595f196a658ab98e6
ARG RUSTUP_AARCH64_SHA256=1ddf36182ac5d1782dbeefcb9bea7f5f9412d88f4a0d5047b1564a223624e8c6
ARG LLVM_RELEASE=llvm-musl-23.1.5-c4f9b08
ARG LLVM_VERSION=23.1.5
ARG LLVM_X86_64_SHA256=8039dfa9e5b2ee53b04c1dcf94d65bd76c27842b0d4128c5a7bc6ba21d345fec
ARG LLVM_AARCH64_SHA256=7055513530fc60361e29d01d5c849d356b25e9e38124811a420970941dd32979

RUN apk add --no-cache \
  ca-certificates=20261020-r0 \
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
    && /opt/llvm/bin/clang -shared -nostdlib -Wl,-soname,libgcc_s.so.1 -Wl,--whole-archive /opt/llvm/lib/libunwind.a -Wl,--no-whole-archive -L/usr/lib -o /usr/lib/libgcc_s.so.1 \
    && ln -s libgcc_s.so.1 /usr/lib/libgcc_s.so

RUN case "$TARGETARCH" in \
        amd64) arch=x86_64; sum="$RUSTUP_X86_64_SHA256" ;; \
        arm64) arch=aarch64; sum="$RUSTUP_AARCH64_SHA256" ;; \
        *) echo "unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
    esac \
    && curl -fsSL -o /tmp/rustup-init "https://static.rust-lang.org/rustup/archive/${RUSTUP_VERSION}/${arch}-unknown-linux-musl/rustup-init" \
    && echo "$sum  /tmp/rustup-init" | sha256sum -c - \
    && chmod +x /tmp/rustup-init \
    && /tmp/rustup-init -y --default-toolchain none \
    && rm /tmp/rustup-init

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
RUN cd /tmp/toolchain && cargo install --locked --target "${TARGET}" --version 3.1.2 --root /usr/local jaq

COPY scripts/build-sqlite-static.sh scripts/sha3-file.py /tmp/
RUN PATH="/opt/laputa/cpython/bin:$PATH" CC=/usr/local/bin/tansu-clang sh /tmp/build-sqlite-static.sh /opt/tansu-sqlite

WORKDIR /work
