"""Run the worker on Modal, only while there is something to do.

Modal runs functions rather than machines that stay up, so the worker is started
by a call, takes jobs the way it does everywhere else, and exits once none has
come for a while. docs/headless.md has the steps.
"""

import json
import os
import subprocess
import urllib.request

import modal

GPU = os.environ.get("WORKER_GPU", "L40S")
IDLE_SECONDS = 120
CHECK_MINUTES = 5

app = modal.App("comfyui-worker")

# The `ready` image, with the environment of the lock inside. `add_python` is for
# Modal's own runner; ComfyUI uses the Python from the lock.
image = modal.Image.from_registry(
    os.environ.get("WORKER_IMAGE", "ghcr.io/you/comfyui-worker:latest"), add_python="3.13"
)
data = modal.Volume.from_name("comfyui-worker-data", create_if_missing=True, version=2)
# SERVER_1_URL, SERVER_1_HOST_ID and SERVER_1_HOST_SECRET.
secret = modal.Secret.from_name("comfyui-worker")


# One container: a host on the job server is one machine.
@app.cls(
    image=image,
    gpu=GPU,
    volumes={"/data": data},
    secrets=[secret],
    max_containers=1,
    timeout=24 * 60 * 60,
    scaledown_window=2,
)
class Worker:
    @modal.method()
    def work(self) -> None:
        self.process = subprocess.Popen(
            ["bun", "src/index.ts"],
            cwd="/app",
            env={**os.environ, "EXIT_WHEN_IDLE_MS": str(IDLE_SECONDS * 1000)},
        )
        code = self.process.wait()
        if code != 0:
            raise RuntimeError(f"the worker exited with code {code}")

    @modal.exit()
    def stop(self) -> None:
        """Modal is taking the container away: let the worker hand its job back."""
        process = getattr(self, "process", None)
        if process and process.poll() is None:
            process.terminate()
            process.wait(timeout=25)


@app.function(secrets=[secret], schedule=modal.Period(minutes=CHECK_MINUTES))
def wake() -> None:
    """Start the worker when jobs are waiting. Costs a second of CPU each time.

    A job server that calls `Worker().work.spawn()` itself when a job comes in
    does not need this.
    """
    stats = Worker().work.get_current_stats()
    if stats.num_total_runners > 0 or stats.backlog > 0:
        return

    url = os.environ["SERVER_1_URL"].rstrip("/")
    host = os.environ["SERVER_1_HOST_ID"]
    request = urllib.request.Request(
        f"{url}/api/internal/hosts/{host}/heartbeat",
        data=json.dumps(
            {"comfyStatus": "unavailable", "queueRunning": 0, "queuePending": 0, "gpu": None}
        ).encode(),
        headers={
            "Authorization": f"Bearer {os.environ['SERVER_1_HOST_SECRET']}",
            "Content-Type": "application/json",
        },
    )
    with urllib.request.urlopen(request, timeout=10) as response:
        waiting = json.load(response).get("pendingJobs", 0)
    if waiting > 0:
        Worker().work.spawn()
