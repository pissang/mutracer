# MuTracer CLI for Linux x64 hosts with an NVIDIA GPU (Vulkan).
# Build from the repository root:
#   docker build --platform linux/amd64 -f native/cli/Dockerfile -t mutracer-cli .
ARG NODE_IMAGE=node:24-bookworm

FROM ${NODE_IMAGE} AS build
RUN apt-get update \
 && apt-get install -y --no-install-recommends clang patchelf \
 && rm -rf /var/lib/apt/lists/*
ENV RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo PATH=/opt/cargo/bin:$PATH
RUN curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable
WORKDIR /src
COPY . .
ENV MUTRACER_NATIVE_OUTPUT=/build CARGO_TARGET_DIR=/build/target
# Local builds also need distinct frame-cache keys without Git metadata.
ARG MUTRACER_CLI_REVISION
RUN if [ -z "$MUTRACER_CLI_REVISION" ]; then \
      tar --sort=name --mtime=@0 --owner=0 --group=0 -cf /tmp/source.tar src native package*.json && \
      export MUTRACER_CLI_REVISION="$(sha256sum /tmp/source.tar | cut -d' ' -f1)" && rm /tmp/source.tar; \
    fi \
 && npm ci \
 && npm ci --prefix native/toolchain --include=optional \
 && export MUTRACER_SCRIPTC="$(node native/toolchain/compiler.mjs)" \
 && npm run native:scene:static \
 && MUTRACER_AOT_ARCHIVE=/build/render-core.lib.a \
    cargo build --release --locked --manifest-path native/cli/Cargo.toml \
 && npm --prefix cli run build \
 && mkdir -p /out/js \
 && cp /build/target/release/mutracer /out/ \
 && cp -r cli/dist cli/src cli/examples cli/package.json cli/templates.json cli/README.md cli/skills /out/js/ \
 && cp -r native/cli/examples /out/examples \
 && mkdir -p /out/examples/assets /out/js/examples/assets \
 && cp examples/assets/chess.glb /out/examples/assets/ \
 && cp examples/assets/chess.glb /out/js/examples/assets/ \
 && sed -i 's#\.\./\.\./\.\./examples/assets/#./assets/#' /out/examples/turntable.json \
 && sed -i 's#\.\./\.\./examples/assets/#./assets/#' /out/js/examples/turntable.js

FROM ${NODE_IMAGE}-slim AS base
# The NVIDIA container runtime mounts the Vulkan driver only with the graphics capability.
ENV NVIDIA_VISIBLE_DEVICES=all NVIDIA_DRIVER_CAPABILITIES=all
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
    ca-certificates ffmpeg libvulkan1 libegl1 libx11-6 libxext6 vulkan-tools openssh-server \
 && rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_*
COPY --from=build /out/mutracer /usr/local/bin/mutracer
COPY --from=build /out/js /opt/mutracer-node
COPY --from=build /out/examples /opt/mutracer/examples
RUN cd /opt/mutracer-node && npm install --omit=dev --no-save --no-package-lock three@~0.185.0 \
 && ln -s /opt/mutracer-node/dist/main.mjs /usr/local/bin/mutracer-node \
 && mutracer-node guide > /dev/null \
 && mutracer-node guide skill > /dev/null
ENV MUTRACER_BIN=/usr/local/bin/mutracer
COPY native/cli/docker-entrypoint.sh /usr/local/bin/mutracer-entrypoint
WORKDIR /workspace
ENTRYPOINT ["mutracer-entrypoint"]

# RunPod Serverless worker: docker build --target serverless ...
FROM base AS serverless
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv \
 && rm -rf /var/lib/apt/lists/* \
 && python3 -m venv /opt/venv \
 && /opt/venv/bin/pip install --no-cache-dir runpod==2.5.0
COPY native/cli/serverless/handler.py /opt/mutracer/handler.py
CMD ["/opt/venv/bin/python", "-u", "/opt/mutracer/handler.py"]

# Default target: an interactive container for pods and docker run.
FROM base AS runtime
CMD ["serve"]
