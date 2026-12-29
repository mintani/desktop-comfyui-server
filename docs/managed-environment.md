# Managed ComfyUI environments

The app can run a ComfyUI it installed itself, from a **lock** that says exactly
what goes in: the ComfyUI commit, the Python version, every package with its
hash, every custom node with its commit. Give the same lock to a Windows desktop
and a headless Linux box and both run the same thing.

This is off by default. Until it is switched on, the app starts the ComfyUI you
point it at and nothing here applies. A ComfyUI you installed yourself is never
modified; at most its `models` folder is shared.

## Three documents

| Document | Written by | Says |
| --- | --- | --- |
| **Definition** (`comfy-env.json`) | a person | what is wanted: `latest`, `v0.49.0`, `main`, `3.13` |
| **Lock** (`comfy-env.lock.json`) | `env lock` | what gets installed, down to commits and hashes |
| **Report** | each machine | what is installed there, and whether it matches |

All three carry `schemaVersion: 1`. The shapes are defined once, in
[`src/env/schema.ts`](../src/env/schema.ts); the JSON Schemas in
[`schemas/`](../schemas) are generated from it for editors and other servers.

### Definition

```json
{
  "$schema": "../schemas/environment-definition.schema.json",
  "schemaVersion": 1,
  "name": "video",
  "comfyui": "latest",
  "python": "3.13",
  "targets": ["windows-x64-cu130", "linux-x64-cu130"],
  "comfyArgs": ["--disable-pinned-memory"],
  "constraints": ["torch==2.14.1", "torchvision==0.29.1"],
  "packages": ["torchaudio==2.11.0"],
  "customNodes": [
    { "repo": "Kosinkadink/ComfyUI-VideoHelperSuite", "ref": "main" }
  ],
  "requiredNodes": ["MiniMaxH3ImageToVideo", "VHS_VideoCombine"],
  "models": [
    {
      "dest": "loras",
      "filename": "style.safetensors",
      "url": "https://huggingface.co/owner/repo/resolve/main/style.safetensors",
      "minComfyui": "0.38.0",
      "minCuda": "13.0"
    }
  ]
}
```

- `comfyui` and a node's `ref` take a tag, a branch, a commit, or `latest` (what
  GitHub shows as the latest release; the default branch when there is none).
- `targets` are `<os>-<arch>-<accelerator>`. The accelerator is a PyTorch build:
  `cpu`, `cu130`, `rocm7.2`.
- `comfyArgs` are ComfyUI's start options. Only options about speed, memory and
  precision are accepted; one that opens a port or reads a path is refused.
  Options that depend on the machine, such as `--lowvram`, belong on the ComfyUI
  page or in `COMFY_ARGS` instead.
- `constraints` keep a version from moving, `packages` add one nothing asks for.
  Each PyTorch index moves at its own pace, so pin `torch` here if every target
  has to have the same version.
- A node's `requirements` replaces its `requirements.txt` when that file asks for
  something a lock cannot hold.
- `requiredNodes` are node classes that must exist after installing.
- A model on Hugging Face needs only its URL. Anything else needs `sha256` and
  `sizeBytes` too. `minComfyui` and `minCuda` say what it needs to load or to run
  at a sensible speed; `env lock` refuses a lock that is too old for its models.

### Lock

```jsonc
{
  "schemaVersion": 1,
  "name": "video",
  "createdAt": "2026-12-23T09:00:00.000Z",
  "python": "3.13.18",
  "comfyui": { "repo": "Comfy-Org/ComfyUI", "ref": "v0.49.0",
               "version": "0.49.0", "commit": "<40 hex>", "sha256": "<digest of its files>" },
  "comfyArgs": ["--disable-pinned-memory"],
  "customNodes": [
    { "name": "ComfyUI-VideoHelperSuite", "repo": "Kosinkadink/ComfyUI-VideoHelperSuite",
      "ref": "main", "commit": "<40 hex>", "sha256": "<digest of its files>" }
  ],
  "targets": {
    "linux-x64-cu130": {
      "cuda": "13.0",             // what PyTorch is built for; null without CUDA
      "minDriver": 580,           // the oldest NVIDIA driver that runs it
      "packages": [
        { "name": "torch", "version": "2.14.1+cu130", "url": "https://…whl", "sha256": "…" }
      ]
    }
  },
  "requiredNodes": ["MiniMaxH3ImageToVideo"],
  "models": [ { "dest": "loras", "filename": "…", "url": "…", "sha256": "…", "sizeBytes": 1 } ]
}
```

[`examples/comfy-env.json`](../examples/comfy-env.json) is a definition to start
from. Its PyTorch 2.14.1 for CUDA 13.0 made one MiniMax H3 run on Windows take
69 to 74 s, where 2.11.0 for CUDA 12.8 took 194 s with everything else the same.

Each target names its CUDA and driver because the wrong pair rarely fails: it
runs, many times slower. A machine takes the newest build its driver can run and
refuses a lock when there is none.

A lock is identified by the SHA-256 of its content, without `name`, `createdAt`
and `models`. Models are left out on purpose: adding a LoRA must not rebuild
ComfyUI everywhere. They are tracked on their own, by `readyModels`.

### Report

Sent in every heartbeat as `environment`, and shown on the ComfyUI page.

```jsonc
{
  "schemaVersion": 1,
  "mode": "managed",              // "own": the user's ComfyUI
  "state": "match",               // see below
  "wanted": "<lock id>",
  "current": "<lock id>",
  "reason": "…",                  // for drift and failed
  "target": "linux-x64-cu130",
  "comfyui": "0.49.0", "python": "3.13.18", "torch": "2.14.1+cu130",
  "cuda": "13.0", "driver": "580.65.06",
  "memory": { "total": 34359738368, "free": 21474836480 },
  "comfyArgs": ["--disable-pinned-memory", "--lowvram"],   // the lock's, then the machine's
  "customNodes": [ { "name": "…", "commit": "…" } ],
  "blockedPresets": [ { "id": "h3", "reason": "missing-nodes", "nodes": ["MiniMaxH3ImageToVideo"] } ]
}
```

| `state` | Meaning |
| --- | --- |
| `unmanaged` | the user's own ComfyUI; versions are reported, nothing is enforced |
| `waiting` | managed, but no lock has arrived yet |
| `updating` | the wanted lock is being installed, checked or switched to |
| `match` | what runs is what is wanted |
| `drift` | the right lock, but not what it says: changed files or packages, another PyTorch, an old driver, no GPU |
| `failed` | the wanted lock did not work here; the previous environment keeps running |

## Installing, updating, going back

```
<data>/comfy/
  state.json            which environment is current, which came before
  wanted.lock.json      the last lock received
  uv/  python/  cache/  tools and downloads
  envs/<id>-<n>/        ComfyUI, custom nodes, .venv, lock.json, files.json
  shared/               models, input, output, user: survives every update
```

1. **Build beside.** The new environment gets its own directory. The running one
   is not touched, and jobs keep going. Packages unchanged since the last lock
   come from the cache as hard links, so an update costs little disk.
2. **Wait for the run in flight**, and claim nothing new.
3. **Verify.** Start the new ComfyUI on a spare port with a throwaway user
   folder. It must answer, no custom node may fail to import, and `/object_info`
   must list every `requiredNodes` entry.
4. **Switch.** One atomic write to `state.json`, then ComfyUI restarts on its
   usual port. If it does not come up, the switch is undone.

Someone using ComfyUI's own page is waited for too, before the check and again
before the switch. An update is dropped when another mode was chosen meanwhile.

A lock that fails is remembered with its reason. Downloads are tried three
times, a failed check once; then it waits for a different lock or for someone to
press *Try again*. **Roll back** returns to the environment before, and also
refuses the lock it left, so the next sync does not undo the rollback.

*Repair* rebuilds the same lock into a new directory and goes through the same
steps. The current and previous environments are kept; older ones are deleted.

**Following upstream** is done by whoever keeps the definition, not by the
machines: run `env lock` again, try the result on one machine, then publish it.
No machine looks for newer versions by itself.

## Distributing a lock

A machine takes its lock from the first of these that has one:

1. the file path or URL set on the ComfyUI page (or `COMFY_ENV_LOCK`)
2. the highest-priority job server that sends one **and** has *Accept its ComfyUI
   environment* ticked

The last lock from a server is kept for when that server is out of reach. Once
the box is cleared or the server removed, it is not installed any more, and
neither are its models downloaded; what is already installed keeps running.

A server adds two optional things to the manifest:

```jsonc
{
  "environment": { "required": true, "lock": { /* the lock */ } },
  "presets": [
    { "id": "h3", "name": "…", "models": [],
      "requires": { "environment": true, "nodes": ["MiniMaxH3ImageToVideo"],
                    "comfyui": "0.38.0", "cuda": "13.0" } }
  ]
}
```

- `environment.required`: every job from this server needs the environment. A
  machine that does not match claims nothing from it.
- `presets[].requires`: this preset needs it, or needs these node classes, or at
  least these versions. `minComfyui` and `minCuda` on its models count too. A
  machine that falls short lists the preset in `blockedPresets`, and the server
  leaves it out of what it hands that machine.

All but `requires.environment` also work for machines running their own ComfyUI,
which is where an outdated install shows up.

A machine sees a new lock within ten minutes, or at its next heartbeat when the
server gives its manifest a version (see [*Manifest*](job-server-protocol.md#manifest)).

## Compatibility

| Server | App | What happens |
| --- | --- | --- |
| old | new | no `environment` in the manifest, nothing is enforced; the extra heartbeat field has to be ignored, as unknown fields already are |
| new | old | the app ignores the manifest fields and sends no report; the server decides whether to trust such a machine |
| new | new, own ComfyUI | versions and blocked presets are reported; `required` stops claims |

Whatever the server does, the app checks a workflow's node classes against
ComfyUI before queueing it, and fails the job with the missing names instead of
`HTTP 400`.

A lock with a `schemaVersion` this app does not know is refused with a request to
update the app. The current environment keeps running.

## What could go wrong, and what guards it

Installing a custom node means running someone else's code as your user. The
guards below make sure it is the code the lock names; they do not make it
harmless. Read a node before putting it in a definition.

| Threat | Guard |
| --- | --- |
| a job server pushes code to a machine | off per server until ticked; changing a server's URL clears the tick |
| a repository is changed after review | pinned to a commit, and the unpacked files must match the digest in the lock |
| a package is replaced | exact wheel URL and SHA-256, `uv --require-hashes`, from PyPI and pytorch.org only |
| install-time scripts | wheels only, so no `setup.py` runs; a node's `install.py` is never run |
| start options that open the machine up | an allowlist of options; ComfyUI only listens on `127.0.0.1` |
| paths that escape (`../`, absolute, links) | names are single path segments, archives with links or outside paths are refused |
| odd repository names or URLs | GitHub `owner/name` only, never a free-form URL |
| secrets reaching a node | server secrets and `UI_TOKEN` are taken out of ComfyUI's environment |
| secrets in shared files | locks and reports have no field for one; URLs with credentials are refused |

GitHub serves a commit of any fork under the name of the original repository, so
a lock can name `Comfy-Org/ComfyUI` and a commit that was never part of it.
Whoever makes the lock is trusted with that, as with the custom nodes.

What is left: a node runs as the same user as the app, so it can read that user's
files, `.state.json` included. Use a separate user or a container where that
matters.
