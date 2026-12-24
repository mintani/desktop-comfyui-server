# Running without a screen: Linux, Docker, cloud GPUs

One image and a handful of environment variables run the same worker anywhere:
it installs the ComfyUI of a [lock](managed-environment.md), asks a job server
for work, and hands back what it could not finish.

Needs an NVIDIA GPU with driver 580 or newer for a `cu130` lock (525 for CUDA
12). CUDA itself comes with the packages.

## Settings

| Variable | Meaning |
| --- | --- |
| `SERVER_1_URL`, `SERVER_1_HOST_ID`, `SERVER_1_HOST_SECRET` | the job server. One host id per machine that runs at the same time |
| `SERVER_1_ACCEPT_ENVIRONMENT=true` | install the environment this server hands out. Runs code it chooses |
| `COMFY_ENV_LOCK` | a lock file or URL, in place of the server's |
| `COMFY_MANAGED=true` | install and run a ComfyUI of the app's own (set in the image) |
| `COMFY_AUTOSTART=true` | start ComfyUI with the worker (set in the image) |
| `COMFY_ACCELERATOR` | `cu130`, `cpu`, … Read from the driver when unset |
| `COMFY_ARGS` | extra ComfyUI options for this machine, like `--lowvram` |
| `COMFY_MODELS_DIR` | the models folder (`/data/models` in the image) |
| `COMFY_ENV_DIR` | where the environment goes (`DATA_DIR/comfy` unless set) |
| `EXIT_WHEN_IDLE_MS` | exit with code 0 after this long without a job. Not while installing or downloading |
| `UI_ENABLED`, `UI_HOSTNAME`, `UI_TOKEN` | the page is off in the image. To turn it on, set all three |

Everything worth keeping is under `DATA_DIR`: models, ComfyUI, settings. These
variables seed the settings; a value saved from the page wins over them.

## Docker

```bash
docker build --target worker -t comfyui-worker .

docker run -d --name worker --init --gpus all --restart on-failure \
  --stop-timeout 30 --env-file worker.env -v comfyui:/data comfyui-worker
```

The first start downloads ComfyUI and PyTorch into the volume, several GB. Later
starts reuse them.

**With the environment inside.** When machines start from nothing, put it in the
image instead, so each start does not install it again:

```bash
docker build --target ready -t comfyui-worker \
  --build-arg LOCK=comfy-env.lock.json --build-arg ACCELERATOR=cu130 .
```

Build a new image when the lock changes. Until then a worker that accepts a newer
lock installs it at every start, because a container forgets what it changed.

Models stay out of the image either way. So do secrets: `.dockerignore` lets only
the source and lock files in, and credentials are given at start.

## systemd, without Docker

```bash
sudo useradd --system --create-home comfyui
sudo git clone https://github.com/mintani/desktop-comfyui-server /opt/desktop-comfyui-server
cd /opt/desktop-comfyui-server && sudo bun install --production --ignore-scripts
sudo install -m 600 worker.env /etc/comfyui-worker.env
sudo cp deploy/systemd/comfyui-worker.service /etc/systemd/system/
sudo systemctl enable --now comfyui-worker
journalctl -fu comfyui-worker
```

Bun has to be at `/usr/local/bin/bun`. On a machine without a page to click on:

```bash
sudo -u comfyui DATA_DIR=/var/lib/comfyui-worker bun src/index.ts env status
```

`env rollback` and `env install <lock>` work the same way with the service
stopped. The exit code of `env status` is 0 only when everything matches.

## When the machine is taken away

On `SIGTERM` the worker tells the job server it is letting go of its job
(`POST /jobs/:id/release`), stops ComfyUI and exits; the first part takes under
three seconds. The job starts over on another machine: a half-made video is not
kept. If the machine disappears without a signal, the job server notices that
heartbeats stopped, or that `currentJob` in the next one is not the job it handed
out.

| | Notice before it goes |
| --- | --- |
| Runpod | none needed: pods are on demand, there are no spot pods |
| Modal | every GPU function can be interrupted; 30 s to clean up, then it is started again |
| Google Cloud Spot | up to 30 s, best effort; a notice of 120 s can be set on top |
| AWS Spot | 2 min |

## Runpod

1. Push the `ready` image to a registry.
2. Create a network volume in a region that has the GPU, big enough for the
   models.
3. Create a pod with the image, the volume and the variables; put the host secret
   in a Runpod secret. The volume is mounted at `/workspace`, so add
   `DATA_DIR=/workspace` and `COMFY_MODELS_DIR=/workspace/models`.
4. To pay only while there is work, set `EXIT_WHEN_IDLE_MS=600000` and the
   restart policy `ON_FAILURE`: exit code 0 then stops the pod. Something has to
   start it again, by hand or through Runpod's API.

## Modal

Modal runs functions, not machines that stay up. The worker still asks for jobs
itself: a call starts it, it works until nothing has come for two minutes, and
exits. That keeps one protocol for every machine, and the job server needs no
address to reach a worker at.

```bash
uvx modal secret create comfyui-worker SERVER_1_URL=… SERVER_1_HOST_ID=… SERVER_1_HOST_SECRET=…
WORKER_IMAGE=registry.example.com/comfyui-worker:1 WORKER_GPU=L40S \
  uvx modal deploy deploy/modal/worker.py
```

Use the `ready` image. Models go to the Volume `comfyui-worker-data`. `wake` looks
for waiting jobs every five minutes, on a CPU; a job server that starts the
function itself removes that wait. One run lasts at most 24 hours.

## Google Cloud and AWS

1. Start a GPU machine from an image that has the NVIDIA driver, Docker and the
   NVIDIA Container Toolkit (Deep Learning VM on Google Cloud, Deep Learning Base
   AMI on AWS): `g2-standard-8` (L4, 24 GB) or `g6.2xlarge` (L4, 24 GB).
2. Attach a disk for `/data` that outlives the machine.
3. Run the `docker run` line above, with that disk in place of the volume.
4. To pay only while there is work, set `EXIT_WHEN_IDLE_MS`, and shut the machine
   down when the container is done: `docker wait worker && sudo shutdown -h now`.
   A stopped machine costs its disk.

Keep the credentials in Secret Manager or Parameter Store and write
`worker.env` from there at boot, not in the machine's metadata.
