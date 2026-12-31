# Guide

How each part of the app works. To install it, see the [README](../README.md#install).

## The window

One tab per subject, so the thing you came to change is a click away rather
than somewhere down a long page.

**Workflows** is where it opens: add a workflow, see what each one exposes,
choose the one used for jobs that do not name one, delete the ones you are
done with.

**ComfyUI** points the app at your install — where it is, and optionally the
command to run there — and starts and stops it, with the tail of its output so
a wrong command explains itself. A ComfyUI started here that crashes is started
again on its own. When it keeps crashing right after starting, the app restarts it
three times, then stops trying and says why in the log. Models a job server asks
for are listed there until they are in place: waiting, checking, downloading, or
failed and why. An *Outputs* panel shows how much disk ComfyUI's output folder holds, with a button — and an optional
standing rule — that deletes files older than a chosen number of days.

**Servers** attaches job servers: link one with a code from its own UI, or fill
a row in by hand; reorder and disable them here too. The order is the priority.

**Accepting** says when job servers get work out of this machine — a hold for
the next while, or a daily window. How long one run may take is set here too.

**Runs** is the history: every job claimed from a job server, narrowed by state
and flipped into a gallery of everything the filtered runs produced. *Interrupt*
asks ComfyUI to abort the run in flight.

A run in flight carries a bar — the steps ComfyUI has done out of the steps it
expects, and the node it is on — so a slow workflow can be told from a stuck
one, and the status bar carries the percentage on every page.

The header shows the app's version, switches the theme and the language, and has a
button for the app's own settings. Below it, the status bar shows ComfyUI's queue,
VRAM, free memory and the job servers that answer.

## What this machine will start

Beside *Start ComfyUI* is a dot with three states, picked the way a chat app
picks a presence.

| | | Jobs from a job server | ComfyUI |
| --- | --- | --- | --- |
| 🟢 | **Accepting** | yes | left alone |
| 🟡 | **Not accepting** | no | left alone |
| 🔴 | **Stopped** | no | shut down |

*Not accepting* is the one worth knowing about. It stops the queue without
disconnecting from anything: job servers still see the machine, they just get
nothing from it until you switch back, and ComfyUI stays up for whatever you
want to do with it yourself.

*Stopped* is the heavy one. It shuts ComfyUI down to give the GPU back, which
takes the running generation with it, so it asks before it does.

All three say what ComfyUI is to do, so the picker is greyed out until ComfyUI
is up: start it first, then say what it takes on. A machine whose ComfyUI is not
answering claims nothing from a job server either, whatever its state says.

The same three are in the tray, so it can be changed with the window closed.

## When it accepts

*Accepting* does not have to mean right now. On the Accepting page:

- **Hold off for** 15, 30 or 60 minutes. The machine stops taking jobs and
  starts again on its own, which is what you want when the GPU is yours for the
  next half hour and remembering to switch back is the hard part.
- **Every day, only between two times.** 02:00 to 08:00 lends the GPU out
  overnight. An end before the start crosses midnight, so that window is tonight
  until tomorrow morning rather than an error.

Both only hold jobs back. ComfyUI stays up and job servers still see the
machine — they simply get nothing out of it until the hold is over. The header
says which of the two is holding it and the status bar says how much is left.

A hold is stored with its end time rather than counted down in memory, so
restarting the app in the middle of one does not start claiming early.

## How long a run may take

*Time limits*, on the same page, holds two limits, both in minutes:

- **Longest run**, 240 unless changed. It counts from when ComfyUI starts the
  run. Waiting in ComfyUI's queue is not counted as running, but a run that has
  waited this long without starting is given up on as well.
- **Longest without progress**, 30 unless changed. Loading a model or decoding a
  video reports nothing until it is done, so a short value here cuts off runs
  that are fine. It is only applied while ComfyUI's progress can be heard.

A run over a limit is stopped in ComfyUI, or taken off its queue, and nothing
else there is touched. A change applies to the run in flight too. A blank box
follows `JOB_TIMEOUT_MS` and `JOB_STALL_MS`; when only `JOB_TIMEOUT_MS` is set,
and to more than 30 minutes, it is the limit without progress as well.

## The tray

Closing the window does not stop anything. The app stays in the tray with:

| Menu item | What it does |
| --------- | ------------ |
| **Open** | brings the window back |
| **Generation** | the three states above, *Stopped* asking first |
| **Stop ComfyUI** | stops the ComfyUI this app started |
| **Check for updates** | asks GitHub for a newer release now. Installing one stops what is still generating, and hands a job from a job server back to it |
| **Quit** | stops the app and its server at once, without shutting ComfyUI down first. Use **Stop ComfyUI** before it |

Three things are set from the app's settings button rather than the tray:

- **Start when the computer starts**
- **Closing the window** — keep running in the tray, or quit
- **Notify about failures** — a desktop notification when a job fails, a job server
  stops answering, or ComfyUI crashes. The page asks for permission. This choice is
  kept by the page, not with the app's settings

## Pointing it at ComfyUI

On the ComfyUI page, put the folder in *Directory*:

| What you installed | What to enter | What gets run |
| ------------------ | ------------- | ------------- |
| ComfyUI portable | the folder holding `python_embeded` | `python_embeded\python.exe -s ComfyUI\main.py` |
| A git clone with a venv | the folder holding `main.py` | `.venv\Scripts\python.exe main.py` |
| Anything else | the folder to run in | whatever you put in *Start command* |

Quote a path that has a space in it. Leaving *Start command* blank means "work
it out from the directory".

If ComfyUI is already running when the app starts, that is fine — the app
notices it and simply does not claim to have started it. Only a ComfyUI the app
launched can be stopped from the app.

## A ComfyUI the app manages

Under *Environment* on the ComfyUI page, *Managed* makes the app install its own
ComfyUI beside yours, from a **lock**: one file that names the exact ComfyUI,
Python, PyTorch, packages, custom nodes and start options. Every machine given
the same lock runs the same thing, on Windows and Linux.

- The lock comes from a file or URL you name, or from a job server you allow to
  send one. That is a tick box per server, off by default, because a lock
  installs custom nodes, and those are programs.
- An update is built next to what is running, started once to check it, and
  switched to between jobs. If it does not work the old one stays. *Roll back*
  returns to the one before.
- *Repair* rebuilds an environment that something has changed.
- Your own ComfyUI is not touched, and its models folder can be shared.

Making a lock, on any machine:

```bash
cp examples/comfy-env.json .                  # a starting point, on CUDA 13
bun src/index.ts env lock comfy-env.json      # writes comfy-env.lock.json
bun src/index.ts env install comfy-env.lock.json
```

[`managed-environment.md`](managed-environment.md) describes the
files, the update steps, and what guards against a bad lock.

## Bring your own workflow

In ComfyUI, turn on **Settings → Lite Graph → Enable Dev mode options**, then
use **Workflow → Export (API)**. Upload the JSON on the Workflows page.

ComfyUI's API format is a flat map of node id to node, and each node records its
class and how its inputs are wired. That is enough to find the interesting
inputs without being told:

| Parameter   | How it is found                                                       |
| ----------- | --------------------------------------------------------------------- |
| `images`    | every `LoadImage`-style node, in node-id order                        |
| `positive`  | follow a sampler's `positive` link back to the node holding the text  |
| `negative`  | same, via the `negative` link                                         |
| `seed`      | every node with a `seed` / `noise_seed` input, all set together       |
| `length`    | a node with a numeric `length` input (frame count on video workflows) |
| `frameRate` | a node with a numeric `frame_rate` input                              |

The Workflows page shows which of these were found, so a workflow that needs
help is obvious before a job server sends work. Input images go into the
loaders in the order listed, so a workflow that compares two pictures takes
them as its loaders are numbered; the sidecar below fixes the order when that
is wrong. A parameter whose slot was not found is simply ignored — a workflow
with no `LoadImage` takes no input image, and images beyond the loaders a
workflow has are dropped with a note in the log.

*Check* on a workflow's row goes further: it asks the running ComfyUI — via
`/object_info` — whether every node type in the file exists there, and whether
every file-choosing input (checkpoints, LoRAs, VAEs, …) names something
actually installed, without running anything. Inputs the app replaces at run
time, the input image above all, are left out of the check.

Outputs are not detected in advance. Whatever ComfyUI records in its history for
the run is collected, so images, videos and gifs all work with no configuration.

Values are collected the same way. A node that reports something other than a
file — ComfyUI's own *Preview as Text*, a tagger's tag list, a similarity score
— lands in the same history, and the app hands it to the job server as JSON.
That is how a workflow that compares two images and answers with numbers
returns its verdict; see [Result, complete, fail](job-server-protocol.md#result-complete-fail). Give
such a node a title in ComfyUI (double-click its header): the title is how the
server tells one value from another.

When detection gets it wrong, put the mapping in a sidecar named after the
workflow, `<workflow>.slots.json`, beside it in the workflows folder:

```json
{
  "images": [{ "nodeId": "10", "input": "image" }, { "nodeId": "12", "input": "image" }],
  "positive": { "nodeId": "129:93", "input": "text" },
  "negative": { "nodeId": "129:89", "input": "text" },
  "seed": [{ "nodeId": "129:86", "input": "noise_seed" }]
}
```

Only the keys you list are overridden. Set one to `null` to switch that
parameter off. An override naming a node that isn't in the workflow is an error,
reported in the UI rather than silently ignored. `image` — the older single
form — still works and means a one-item `images`.

## Attaching a job server

Left alone, the app only manages ComfyUI. Add a server on the Servers page and
it polls for queued jobs, runs them through the active workflow and uploads the
result — which is the point of the tray: the machine keeps serving with nothing
on screen.

There are two ways to add one:

- **Link.** The job server's own UI issues a short-lived, one-time code. Paste
  the server's URL and that code, and the app fetches its host id and secret
  from the server itself; nothing secret is shown or copied by hand. Linking a
  URL that is already in the list replaces that row's credentials.
- **By hand.** Type the URL, host id and secret the server gave you.

The URL has to be `https://`. Plain `http://` is accepted only for this machine,
a private network address or a name without a domain (`http://nas:8080`),
because the secret is sent as a bearer token on every request and the produced
files travel the same way.

Adding a server is an act of trust. A job can carry its own workflow, and that
workflow runs on your ComfyUI with every custom node you have installed, so a
server you attach can do whatever those nodes can do. Attach servers you run or
know.

Each row has a *Test* button. It sends one heartbeat there and then, so a wrong
secret answers `HTTP 401` immediately instead of looking like an unreachable host
until the next beat. It tests what is on screen, so a secret you have typed but
not saved is the one tried; leaving the box blank tests the stored one.

Several can be served at once. They are asked in the order the list puts them,
so the top of the list is the priority: a server with work queued keeps this
machine until it runs dry, and only then does the next one get a turn.

Because ComfyUI is a single machine, jobs are always run one at a time. Switch
to *Not accepting* and nothing more is claimed, while the job in flight
finishes.

Any server that implements the [protocol](job-server-protocol.md) works.

## Who can reach the UI

The UI can start a process on this machine, so it is worth knowing what protects
it. Binding to `127.0.0.1` is not on its own enough: a page you happen to visit
can make *your* browser post to a local server, and a domain that resolves to
`127.0.0.1` can talk to one as same-origin.

Three checks, in `src/ui/guard.ts`, cover `/api/*`:

| Check | What it stops |
| ----- | ------------- |
| **Host** — only IP literals and `localhost` are answered | a rebound domain name reaching the API |
| **Origin / `Sec-Fetch-Site`** — a cross-site request is refused, reads included | a web page you visited driving this UI, or probing it |
| **`UI_TOKEN`** — off unless set | anyone else on the network |

Requests with no `Origin` at all — `curl`, a script — are allowed through, since
they cannot be a browser being used against its owner.

The page itself is served without these; it is static markup with nothing in it,
and every request it then makes is checked.

The app always sets a fresh `UI_TOKEN` at launch and hands it to its own window
once, so nothing else on the machine can drive it. Running from source, **set
`UI_TOKEN` before changing `UI_HOSTNAME`**: generate one with
`openssl rand -hex 24`, then open the UI once as `http://host:3939/?token=…`.
The page trades it for an `HttpOnly` cookie straight away and clears it from
the address bar, so nothing running in the page can read it afterwards.
Starting with a non-loopback hostname and no token prints a warning at boot.

The page also carries a Content Security Policy that allows scripts, styles,
fonts and requests from this server only. The fonts are bundled, so the page
loads nothing from anywhere else.

Upstream secrets are stored in plain text in `.state.json` under `DATA_DIR`,
the same way `.env` would hold them. On Linux and macOS the file is readable by its
owner only; on Windows it has the permissions of the folder it is in. Treat it like
`.env` all the same.

## Logs

What the app prints is also kept in `logs/` under `DATA_DIR`, for the desktop
app `%APPDATA%\desktop-comfyui-server\logs`: one file a day, 14 days, at most
4 MB a day. Secrets, tokens, link codes and the full addresses of downloads are
left out, and the home folder is written as `~`. Names of models and other
folders are in there, so read a file before sending it to anyone.
