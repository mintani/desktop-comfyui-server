# Job server protocol

For writing a job server the app can work for. To attach the app to one that
exists, see the [guide](guide.md#attaching-a-job-server).

This is what the app speaks to a job server. Every request is sent by the app;
the server only answers. All paths except `link` sit under
`/api/internal/hosts/:hostId` and carry `Authorization: Bearer <hostSecret>`.
Bodies are JSON unless noted. Any non-2xx answer is a failure; where the server
has a reason, `{ "error": "…" }` is the shape the app knows how to show.

| Method | Path                       | Body sent                          | Answer expected                        | Timeout | When                          |
| ------ | -------------------------- | ---------------------------------- | -------------------------------------- | ------- | ----------------------------- |
| POST   | `/api/internal/hosts/link` | `{ code }`                         | `{ hostId, hostSecret, hostName? }`    | 15 s    | once, from *Link*             |
| POST   | `/heartbeat`               | `HostStatus` (below)               | `{ pendingJobs?, manifestVersion? }`   | 10 s    | every 30 s, and from *Test*   |
| POST   | `/jobs/claim`              | —                                  | `ClaimedJob` (below), or `204` if idle | 10 s    | every 5 s while accepting     |
| GET    | `/jobs/:jobId/source`      | —                                  | the input video, raw                   | 30 min  | when the claim has `sourceVideo` |
| POST   | `/jobs/:jobId/result`      | the produced file, raw             | any 2xx                                | 120 s, and 16 s for each MB | after a run that made a file  |
| PUT    | `/jobs/:jobId/results/:index` | one of several files, raw       | any 2xx                                | as for `result` | after a run whose claim asked for `results` |
| POST   | `/jobs/:jobId/complete`    | `{ data }` (below)                 | any 2xx                                | 10 s    | after `result`, or at once    |
| POST   | `/jobs/:jobId/fail`        | `{ reason }`                       | any 2xx                                | 10 s    | when a run gives up           |
| POST   | `/jobs/:jobId/release`     | `{ reason }`                       | any 2xx, or `404`                      | 3 s     | when shut down during a job   |
| GET    | `/manifest`                | —                                  | `Manifest` (below), or `404`           | 15 s    | at start, every 10 min, and when its version changes |
| PUT    | `/object-info`             | ComfyUI's `/object_info` JSON      | any 2xx, or `404`                      | 60 s    | with the manifest sync        |

`manifest`, `object-info` and `release` are optional: a `404` is taken as "this
server does not do that". The rest is the protocol;
without `link` the server can still be added by hand.

## Heartbeat

```jsonc
{
  "comfyStatus": "available",       // "available" | "busy" | "unavailable"
  "queueRunning": 0,
  "queuePending": 0,
  "gpu": {                          // null when ComfyUI is down or has no GPU
    "name": "NVIDIA GeForce RTX 4090",
    "vramTotal": 25757220864,       // bytes
    "vramFree": 21474836480
  },
  "readyModels": ["checkpoints/foo.safetensors"],  // see Manifest; absent from *Test*
  "currentJob": "…",                // the claimed job in progress, or null; absent from *Test*
  "accepting": true,                // false while the mode, a pause or the hours hold jobs back; absent from *Test*
  "disks": [                        // bytes; one entry for each drive, empty when no folder is set; absent from *Test*
    { "uses": ["models", "outputs"], "total": 2000398934016, "free": 512110190592 }
  ],
  "modelFailures": [                // why models from this server's manifest are missing; absent from *Test*
    { "model": "loras/foo.safetensors", "code": "size", "at": 1798140000000,
      "message": "size mismatch: server says 1000 bytes, manifest 2000" }
  ],
  "modelTasks": [                   // the other missing ones: waiting | checking | downloading; absent from *Test*
    { "model": "vae/bar.safetensors", "state": "downloading" }
  ],
  "features": [                     // what a server may only send to an app that names it
    "source-video",                 // a claim with an input video
    "nested-models",                // a manifest with a dest of several folders
    "multiple-results",             // a claim with workflow.results
    "unload"                        // a claim with workflow.unload
  ],
  "environment": {                  // what ComfyUI here is made of; absent from *Test*
    "schemaVersion": 1,
    "mode": "managed",              // "own" for a ComfyUI the user installed
    "state": "match",               // unmanaged | waiting | updating | match | drift | failed
    "wanted": "<lock id>", "current": "<lock id>",   // null when not managed
    "comfyui": "0.49.0", "python": "3.13.18", "torch": "2.14.1+cu130",
    "cuda": "13.0", "driver": "580.65.06",
    "memory": { "total": 34359738368, "free": 21474836480 },   // bytes
    "customNodes": [{ "name": "…", "commit": "…" }],
    "blockedPresets": [             // presets from the manifest not to send here
      { "id": "h3", "reason": "missing-nodes", "nodes": ["MiniMaxH3ImageToVideo"] }
    ]
  }
}
```

`disks` is the room left where models go and where ComfyUI writes its results:
two entries when those are on different drives. Paths and drive names stay on
this machine.

`modelFailures` and `modelTasks` are the whole list each time, up to 50, empty
when there is nothing to say. A
failure stays while the model is tried again, until it is there or no longer
asked for. `code` is one of `size` (the file at the source is not the size the
manifest says), `incomplete`, `hash`, `http` (the source refused), `connection`,
`stalled`, `disk-full`, `file` (a file on this machine could not be read or
replaced) and `other`; treat one you do not know as `other`. `message` is
English, up to 200 characters, and holds no address and no path of this machine.

`environment` has a [JSON Schema](../schemas/environment-report.schema.json); its
fields are explained in
[`managed-environment.md`](managed-environment.md#report). A server
should leave a preset in `blockedPresets` to another machine. A job assigned to
this host that `currentJob` does not name, some time after the claim, was lost
in a restart and can go back in the queue.

Heartbeats keep going whatever the run mode says, so the server always sees
whether the host is alive; the mode only decides whether `claim` is called, and
`accepting` says so. The answer's `pendingJobs`, if present, is shown in the UI.

## Claim

`204 No Content` means nothing to do. Otherwise:

```jsonc
{
  "jobId": "…",
  "userId": "…",
  "sourceImages": [                      // optional; in the order the workflow's loaders take them
    { "base64": "…", "contentType": "image/png" },
    { "base64": "…", "contentType": "image/jpeg" }
  ],
  "sourceImageBase64": "…",              // the one-image form; "" for no input image
  "sourceImageContentType": "image/png", // both ignored when sourceImages is present
  "sourceVideo": {                       // optional; only for an app with "source-video" in features
    "contentType": "video/mp4"
  },
  "params": {                            // optional; every field optional
    "positivePrompt": "…",
    "negativePrompt": "…",
    "seed": 42,
    "seconds": 5,
    "fps": 16
  },
  "workflow": "my-video"                 // optional, see below
}
```

`workflow` picks what runs:

- **absent or `null`** — the workflow marked active on the Workflows page.
- **a string** — a workflow file of that name in the host's workflows folder.
- **an object** `{ "presetId", "workflowJson", "triggerWords", "results"?, "unload"? }` — the server
  ships the workflow itself. `workflowJson` is an API-format workflow as a
  string; before it is queued the host replaces the literal input values
  `"__INPUT_IMAGE__"` (the first input image's filename as uploaded, with
  `"__INPUT_IMAGE_2__"`, `"__INPUT_IMAGE_3__"` … for the ones after it),
  `"__INPUT_VIDEO__"` (the input video's), `"__SEED__"` (a random seed) and every occurrence of `__TRIGGER_WORDS__`
  inside a string (`triggerWords`, or empty when `null`). `params` is ignored
  for these. `results` asks for [several files](#several-results) instead of one.
  With `"unload": true` the host has ComfyUI let go of its models when the run is
  over, also a failed one, for a workflow whose models would leave no room for
  the next job.

Input images come as `sourceImages`, in the order the workflow's image loaders
take them, or — for a single image — as the `sourceImageBase64` /
`sourceImageContentType` pair, which reads as a one-image list; a server sends
one or the other. Each is uploaded to ComfyUI's input folder and written into
the matching loader. An image with no loader to go to is dropped, with a note
in the host's log.

An input video does not fit in a claim, so `sourceVideo` only announces it. The
host fetches it from `/jobs/:jobId/source` (up to 100 MB), puts it in ComfyUI's
input folder as `desktop-comfyui-server_input.mp4` (or `.webm`, `.mov`, `.mkv`)
and removes it when the run is over, if it knows where that folder is. It is for
workflows the server ships. An app without `source-video` in its heartbeat's
`features` would run the job without the video, so a server should not give it one.

`params` fields are written into the slots detected in a local workflow; a field
whose slot the workflow lacks is dropped. `seconds` becomes a frame count using
`fps`, falling back to the workflow's own frame rate and then to 16. A missing
`seed` is randomised.

A job runs once on this machine for a server-shipped workflow and up to three
times for a local one (transient failures are retried here, 10 s apart, before
the server hears anything). A run that went over a time limit or was interrupted
is not retried. A run may take up to four hours unless the host's owner changed
that — see [How long a run may take](guide.md#how-long-a-run-may-take).

## Result, complete, fail

When a run succeeds the host picks one file — a video if the run produced one,
otherwise the first output — and `POST`s its bytes to `/jobs/:jobId/result` with
the `Content-Type` ComfyUI served it with. Then it calls `/complete` with

```jsonc
{
  "data": [
    { "nodeId": "12", "label": "ccip", "values": { "text": ["0.87"] } },
    { "nodeId": "15", "label": "WD14 Tagger", "values": { "tags": ["1girl, solo, smile"] } }
  ]
}
```

`data` is everything the run's nodes reported besides files, as ComfyUI wrote it
into the history: one entry per node, `label` the node's title in the workflow
(its class when it has none), `values` each key the node reported — a *Preview
as Text* node's `text`, a tagger's `tags` — with its list of values. Nothing is
parsed or converted on the way: a score previewed as text arrives as the string
`"0.87"`, and what it means is between the workflow and the server. `data` is
`[]` when the run reported nothing but files, so a server that only stores
pictures can ignore the body.

A run that reported values and no file at all — a workflow that scores two
images rather than drawing one — skips `/result` and goes straight to
`/complete`. A run that produced neither fails.

If `result` or `complete` is refused, the job is reported to `/fail` instead, so
a server never sees a job stay assigned forever.

`/fail` carries `{ "reason": "<message>" }`, the same text the Runs page shows.

`/release` means the opposite of a failure: the machine is being shut down with
the job unfinished, nothing is wrong with the job, and it should go back in the
queue. It is sent when the server process is asked to stop (`SIGTERM`, `SIGINT`),
and when the desktop app installs an update or crashes. *Quit* in the desktop app
ends that process at once and sends nothing, so watch for missing heartbeats and
for `currentJob` as well.

### Several results

A workflow the server ships can name a list of files in ComfyUI's history, by the
node and the key it is under:

```jsonc
"results": { "nodeId": "9", "key": "compositor_layers" }
```

The host then sends every file of that list and nothing else, in its order, each
to `PUT /jobs/:jobId/results/:index`, counting from 0. When all are there it calls
`/complete` with their number beside the data:
`{ "results": 23, "data": [ … ] }`. What a node says about its files, such as the
name and place of each layer, is in `data` as usual.

A file that breaks off, or is answered with 408, 429 or a 5xx, is sent again up to
five times, about a minute in all, and the files before it are not repeated. The
same goes for `/complete`. So a number or a `/complete` can arrive twice when only
the answer was lost: keep the last file, and answer both with a 2xx. Any other
refusal fails the job, as does a run that made no such files or more than 200.

An app without `multiple-results` in `features` ignores `results` and sends its one
main file to `/result`, so give it no such job.

## Manifest

A server that wants jobs to run against particular model files can publish
them. The host downloads what it lacks into ComfyUI's `models/<dest>/<filename>`,
verifies the SHA-256, and from then on lists that model in every heartbeat's
`readyModels` as `"<dest>/<filename>"`, unless
the running ComfyUI answers `/models/<dest>` without it. A server can use that list to hand a
preset only to hosts that hold its models.

```jsonc
{
  "version": "5f1c0a9e27d3b846",          // optional: see below
  "presets": [
    {
      "id": "anime-v1",
      "name": "Anime v1",
      "models": [
        {
          "filename": "foo.safetensors",
          "url": "https://…/foo.safetensors",
          "sha256": "<64 hex chars>",
          "sizeBytes": 2132625894,
          "dest": "checkpoints",          // a folder under models/, or a path like "Some/model/unet"
          "minComfyui": "0.38.0",         // optional: the first ComfyUI that loads it
          "minCuda": "13.0"               // optional: the PyTorch build it needs
        }
      ],
      "requires": {                       // optional, every field too
        "environment": true,              // the environment below
        "nodes": ["MiniMaxH3ImageToVideo"],
        "comfyui": "0.38.0",
        "cuda": "13.0"
      }
    }
  ],
  "environment": {                        // optional
    "required": true,                     // for every job from this server
    "lock": { /* see managed-environment.md */ }
  }
}
```

A host that lacks what `requires`, `minComfyui` or `minCuda` ask for lists the
preset in the heartbeat's `blockedPresets`. With `environment.required`, a host
on any other environment claims nothing. The lock is installed only where the
user allowed this server to send one.

A server that wants a change picked up at the next heartbeat instead of within
ten minutes answers each heartbeat with a `manifestVersion`, and puts the same
string into the manifest as `version`. The host fetches the manifest whenever
the two differ, and again after the next heartbeat if that failed. Make the
version from what the host acts on (a hash does), without signed links or times:
one that changes on its own has every host fetching every 30 s. Without it, the
host keeps to the ten minutes.

In the portable bundle, models go to `ComfyUI/models`, the folder it reads. A file another models folder on
the machine already has is checked and reused instead of downloaded. A `sha256`
that changes under the same name replaces the file; one the app did not put
there is kept beside it as `<name>.replaced-…`. The old file stays in use until
the new one is complete and checked. A download is given up on when nothing has
arrived for a minute, however long it takes as a whole. `filename` must be a single
path segment. `dest` can be up to eight of them joined with `/`, 200 characters in
all, for models that come as a folder of files; an app without `nested-models` in
`features` leaves out a model with more than one. A segment with another separator,
made of dots or that Windows cannot hold is rejected. The models of an environment
lock still go directly under `models/`. `PUT /object-info` follows the same sync and
carries ComfyUI's `/object_info` verbatim (several megabytes), only when its
content changed, so a server can build a workflow editor's node palette from
what the host actually has installed.

## Limits

What the app accepts from a server. Anything else is refused or left out.

| What | Limit |
| ---- | ----- |
| `jobId`, `presetId`, `hostId` from *Link* | 1 to 128 of `A-Z a-z 0-9 _ . : -` |
| A claim, input images included | 64 MB |
| An input video | 100 MB |
| A manifest | 4 MB |
| Any other answer | 64 KB |
| `manifestVersion` and `version` | 200 characters |
| A model's `url` | `https://`; `http://` only on the server's own host, and only on a private network |
| A model's `sha256` | 64 lower-case hex characters |
| A model's `sizeBytes` | required, up to 200 GB |

## Implementing *Link* in your own job server

*Link* exists so a person never handles the host secret. Your server's UI shows
a code; the person pastes it, with your URL, into the app; the app exchanges the
code for credentials over the network and stores them. Three pieces:

**1. Issue a code.** When someone adds a host in your UI, create the host record
(a fresh `hostId`, a display name) and a code for it. The code is what a person
reads off a screen and types, so keep it short — six to eight characters from an
unambiguous alphabet is plenty when it expires quickly. Store the code, its
`hostId`, an expiry (ten minutes is generous) and a used flag. Show the code
and your server's base URL.

**2. Answer `POST /api/internal/hosts/link`.** It is unauthenticated: the code
is the credential.

```jsonc
// request
{ "code": "K7M2-Q9XD" }

// 200
{ "hostId": "host_01HZ…", "hostSecret": "<random, ≥ 32 bytes, hex or base64>", "hostName": "studio-pc" }

// 4xx — the app shows `error` to the person verbatim
{ "error": "that code has expired" }
```

Look the code up; refuse it when unknown, expired or already used, and mark it
used in the same step as you read it so two hosts cannot both claim one. Then
generate the secret, store only a hash of it against the `hostId`, and return
the secret once in this response. `hostName` is optional; when present the app
shows *linked as \<hostName\>* and otherwise falls back to the URL's host.

Rate-limit this endpoint by client address — a short code is only safe because
guessing is slow and the code dies in minutes.

**3. Check the secret everywhere else.** Every request under
`/api/internal/hosts/:hostId/…` carries `Authorization: Bearer <hostSecret>`.
Hash the bearer, compare it to the stored hash for that `hostId` in constant
time, and answer `401` on a mismatch — the app's *Test* button surfaces that
status directly, which is how a person tells a wrong secret from a wrong URL.

Serve the whole thing over HTTPS. The app refuses a plain `http://` URL unless
it points at loopback, a private network address or a name without a domain,
because the secret travels as a bearer token on every call and the produced
files travel with it.

What the app does after linking: it saves the row (replacing the credentials of
an existing row with the same URL), restarts its agent, and starts heartbeating
and claiming immediately.
