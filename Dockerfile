# A worker without a screen: this server, and a ComfyUI it manages itself.
# docs/headless.md says how to run it. Nothing secret belongs in here; pass
# server credentials as environment variables when starting it.

FROM oven/bun:1.3.13-slim AS worker

# What the wheels of ComfyUI and common custom nodes expect from the system.
# CUDA comes with the PyTorch wheels, the driver from the host.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates libgl1 libglib2.0-0 \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts
COPY src ./src

# Models, state and, unless it is in the image, the ComfyUI environment.
ENV DATA_DIR=/data
ENV COMFY_MODELS_DIR=/data/models
ENV COMFY_MANAGED=true
ENV COMFY_AUTOSTART=true
ENV UI_ENABLED=false

# No ENTRYPOINT: some hosts replace it, or expect to run their own command.
CMD ["bun", "src/index.ts"]

# The same with the environment of one lock inside, so a machine that starts
# from nothing is ready as soon as the image is there:
#   docker build --target ready --build-arg LOCK=comfy-env.lock.json \
#     --build-arg ACCELERATOR=cu130 -t comfyui-worker .
FROM worker AS ready
ARG LOCK=comfy-env.lock.json
ARG ACCELERATOR=cu130
ENV COMFY_ENV_DIR=/opt/comfy
COPY ${LOCK} /app/comfy-env.lock.json
# Checked on the CPU, because a machine that builds images rarely has a GPU.
RUN COMFY_ACCELERATOR=${ACCELERATOR} COMFY_ARGS=--cpu DATA_DIR=/tmp/build \
      bun src/index.ts env install /app/comfy-env.lock.json \
  && bun src/index.ts env clean \
  && rm -rf /tmp/build

# Without --target, the small one.
FROM worker
