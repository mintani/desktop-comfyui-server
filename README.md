# desktop-comfyui-server

<img src="src-tauri/icons/128x128.png" width="88" align="right" alt="" />

[![Release](https://img.shields.io/github/v/release/mintani/desktop-comfyui-server)](https://github.com/mintani/desktop-comfyui-server/releases/latest)
[![License](https://img.shields.io/github/license/mintani/desktop-comfyui-server)](LICENSE)

A desktop app that lends your GPU to a job server. It takes queued jobs, runs
them in ComfyUI on your PC, and sends the results back.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/runs-dark.png">
  <img src="docs/images/runs.png" alt="The Runs page: one job in progress with a bar at 65%, and finished jobs below it with the pictures they made" width="100%">
</picture>

**[Download for Windows](https://github.com/mintani/desktop-comfyui-server/releases/latest)**
· [Guide](docs/guide.md)
· [Without a screen: Linux, Docker, cloud](docs/headless.md)
· [Write a job server](docs/job-server-protocol.md)

> The app is still in development. Use it at your own risk.
>
> 開発中のアプリです。ご使用は自己責任でお願いします。

## What it does

- **Works from the tray.** Close the window and it keeps taking jobs. Hold them off
  for an hour, or accept them only at night.
- **Runs your workflows.** Export one from ComfyUI, and the app finds its prompts,
  seed, length and input images. A job server can also send a workflow with the job.
- **Looks after ComfyUI.** It starts and stops ComfyUI, restarts it after a crash,
  and stops a run that hangs.
- **Can install ComfyUI for you.** A lock file pins ComfyUI, Python, every package
  and every custom node. An update is tested before the switch, and you can roll back.
- **Fetches models.** It downloads the models a job server asks for and checks each
  one against its SHA-256. If one fails, you and the server see why.
- **Handles images, video and values.** A job can bring several images or a video,
  and return one file, a list of files, or values such as tags and scores.
- **Works alone too.** Without a job server it still manages ComfyUI.

The app is in English and Japanese, light and dark.

<table>
  <tr>
    <td width="33%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/workflows-dark.png">
        <img src="docs/images/workflows.png" alt="The Workflows page: an upload form, and installed workflows with the inputs found in each" width="100%">
      </picture>
      <p><b>Workflows</b><br>See which inputs were found.</p>
    </td>
    <td width="33%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/servers-dark.png">
        <img src="docs/images/servers.png" alt="The Servers page: a form for a link code, and one server that is up with two jobs waiting" width="100%">
      </picture>
      <p><b>Servers</b><br>Link one with a code. The order is the priority.</p>
    </td>
    <td width="33%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/accepting-dark.png">
        <img src="docs/images/accepting.png" alt="The Accepting page: buttons to hold jobs off, a daily window, and two time limits" width="100%">
      </picture>
      <p><b>Accepting</b><br>Choose when jobs run, and for how long.</p>
    </td>
  </tr>
</table>

Screenshots show version 0.7.1 with sample data.

## How it fits together

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/how-it-fits-dark.png">
  <img src="docs/images/how-it-fits.png" alt="On your PC, the app's server asks a job server for jobs, runs the workflow in ComfyUI and sends the results back. The window and tray talk to that server over local HTTP and get signed updates from GitHub Releases. ComfyUI reads and writes the models, input and output folders" width="100%">
</picture>

Every connection to a job server starts from your PC, so you open no port for it.
The window is a web page from a [Bun](https://bun.com) server in `src/`. The
desktop shell in `src-tauri/` starts that server, which also runs without the shell.

## Install

### Windows

1. Download `Desktop.ComfyUI.Server_<version>_x64-setup.exe` from the
   [latest release](https://github.com/mintani/desktop-comfyui-server/releases/latest)
   and run it.
2. Windows shows *"Windows protected your PC"*, because the installer is not code
   signed. Choose **More info → Run anyway**.

It installs for the current user. The app looks for a new version at every start and
once a day, and asks before it installs one. It refuses an update whose signature
does not verify.

Coming from 0.4.1 or older? Read the
[0.5.0 notes](https://github.com/mintani/desktop-comfyui-server/releases/tag/v0.5.0)
first: the models folder can change.

### From source

There are installers for Windows only. On another OS, run the server without the
desktop shell. It needs Bun 1.3 or newer.

```bash
git clone https://github.com/mintani/desktop-comfyui-server
cd desktop-comfyui-server
bun install
bun start
```

Open <http://127.0.0.1:3939>. There is no tray, and the settings for it do nothing.

## First steps

1. **ComfyUI page.** Enter the folder of your
   [ComfyUI](https://github.com/comfyanonymous/ComfyUI) and press *Start*. For the
   portable version, that is the folder with `python_embeded` in it. No ComfyUI yet?
   Choose [*Managed*](docs/guide.md#a-comfyui-the-app-manages) and name a lock.
2. **Workflows page.** Upload a workflow saved with **Workflow → Export (API)** in
   ComfyUI. *Check* tells you which nodes or models are missing. Skip this if your
   job server sends its own workflows.
3. **Servers page.** Paste the job server's URL and its one-time code, then press
   *Link*.

The dot at the top says what the PC takes on, and the tray menu has the same choice:

| | | Jobs | ComfyUI |
| --- | --- | --- | --- |
| 🟢 | **Accepting** | yes | stays up |
| 🟡 | **Not accepting** | no | stays up, for your own use |
| 🔴 | **Stopped** | no | shut down, which gives the GPU back |

The [guide](docs/guide.md) covers every page, time limits and unusual workflows.

## Before you attach a server

**Attach only servers you run or trust.** A job can bring its own workflow, which can
do whatever your custom nodes can do. Installing a server's ComfyUI environment is
off until you allow it for that server, because custom nodes are programs.

**What the app connects to.** There is no telemetry. It connects to:

- your ComfyUI, and the job servers you add
- the addresses those servers or your lock give for models
- GitHub, for updates of the app
- GitHub, PyPI and pytorch.org, when it installs a managed ComfyUI

**What a job server learns.** The GPU and its memory, free RAM and disk space, the
versions of ComfyUI, Python and PyTorch, which custom nodes and models are there, and
the job in progress. Disk space is sent without folder paths or drive names. The
server also gets ComfyUI's node list, with the names of the files its nodes can
choose, and the error when a job or an environment update fails.

**What stays on your PC.** Settings, history, workflows and logs are in
`%APPDATA%\desktop-comfyui-server`. Job server secrets are there in plain text, in
`.state.json`, so do not share that file. Logs are kept for 14 days without secrets.

**Who can open the page.** Only this PC, unless you change it. Set `UI_TOKEN` before
you change `UI_HOSTNAME`: the page can start programs. See
[Who can reach the UI](docs/guide.md#who-can-reach-the-ui).

The installers are built by [GitHub Actions](.github/workflows/release.yml) from the
code in this repository.

## Settings for running from source

All are optional. [`.env.example`](.env.example) explains the rest; copy it to `.env`
to change something. The desktop app sets `DATA_DIR`, `UI_PORT` and `UI_TOKEN` itself.

| Variable | Default | Meaning |
| --- | --- | --- |
| `COMFY_URL` | `http://localhost:8188` | ComfyUI's address |
| `COMFY_DIR` | unset | where ComfyUI is installed |
| `UI_PORT` | `3939` | port of the page |
| `UI_HOSTNAME` | `127.0.0.1` | `0.0.0.0` opens the page to your network |
| `UI_TOKEN` | unset | shared secret for the page |
| `UI_ENABLED` | `true` | `false` runs without the page |
| `DATA_DIR` | this directory | where workflows, settings and logs go |
| `WORKFLOW` | the first valid file | workflow used until you choose one |
| `JOB_TIMEOUT_MS` | 4 hours | longest one run may take |
| `JOB_STALL_MS` | 30 minutes | longest a run may go without progress |

`COMFY_DIR` and `SERVER_n_*` are starting values. Once you save the same setting on
the page, the saved one is used.

## Documentation

| | |
| --- | --- |
| [Guide](docs/guide.md) | every page, the tray, workflows, job servers, logs |
| [Managed ComfyUI](docs/managed-environment.md) | locks, updates, rolling back, what guards them |
| [Running without a screen](docs/headless.md) | Linux, Docker, systemd, cloud GPUs |
| [Job server protocol](docs/job-server-protocol.md) | what to implement to hand out jobs |
| [Management API](docs/management-api.md) | everything the window can do, for scripts |

## Development

```bash
bun run dev           # the server, reloaded on change
bun run app:dev       # the desktop app
bun run app:build     # installers in src-tauri/target/release/bundle
bun run check         # oxlint and oxfmt
bun run check-types
bun test              # no network, a stand-in for ComfyUI
```

The desktop app needs [Rust](https://rustup.rs) and Tauri's
[prerequisites](https://v2.tauri.app/start/prerequisites/). Work starts from an issue
and lands on `dev`; `main` holds what has been released.
[`CONTRIBUTING.md`](CONTRIBUTING.md) has the branch, commit and release steps, and
how to add a language.

## License

[MIT](LICENSE). Logos in the diagram are trademarks of their owners.
