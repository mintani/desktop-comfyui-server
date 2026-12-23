/**
 * `env` on the command line: make a lock, try one, and look after a machine with
 * no page to click on.
 */

import { rm, writeFile } from "node:fs/promises";
import { publicReason } from "../redact";
import { loadSettings } from "../settings";
import { findDrift, installedLock, readUsableState } from "./build";
import { createLock } from "./lock";
import { installLock, loadLock, openEnvironment, rollBack, targetFor } from "./manager";
import { lockId, parseDefinition } from "./schema";
import { PATHS, readEnvState, releaseOwnership, writeWantedLock } from "./store";

const USAGE = `usage: env <command>

  lock <definition.json> [lock.json]   make a lock from a definition
  id <lock.json|url>                   check a lock and print its id
  install <lock.json|url>              install a lock, check it and switch to it
  status                               what is installed, and whether it is intact
  rollback                             go back to the environment before this one
  clean                                delete the download cache`;

/** Refuse to work beside a running server, which would not notice the change. */
async function own(): Promise<void> {
  if (!(await openEnvironment())) {
    throw new Error("the server is running, use its page instead or stop it first");
  }
}

async function run([command, first, second]: string[]): Promise<number> {
  switch (command) {
    case "lock": {
      if (!first) break;
      const output = second ?? first.replace(/(\.json)?$/, ".lock.json");
      const lock = await createLock(parseDefinition(await Bun.file(first).json()));
      await writeFile(output, `${JSON.stringify(lock, null, 2)}\n`);
      console.log(`${output}\n${lockId(lock)}`);
      return 0;
    }
    case "id": {
      if (!first) break;
      console.log(lockId(await loadLock(first)));
      return 0;
    }
    case "install": {
      if (!first) break;
      await own();
      const lock = await loadLock(first);
      // A lock can be tried here before the machine is switched to managed mode.
      const settings = await loadSettings();
      await installLock(lock, await targetFor(lock), {
        ...settings,
        environment: { ...settings.environment, mode: "managed" },
      });
      await writeWantedLock({ source: "person", lock });
      return 0;
    }
    case "status": {
      const { current, previous, rejected } = await readUsableState();
      if (!current) {
        console.log("nothing is installed");
        return 1;
      }
      const lock = await installedLock(current);
      const drift = await findDrift(current);
      console.log(
        JSON.stringify(
          {
            name: lock.name,
            lockId: current.lockId,
            target: current.target,
            comfyui: `${lock.comfyui.ref} (${lock.comfyui.commit.slice(0, 12)})`,
            python: lock.python,
            state: drift ? "drift" : "match",
            reason: drift ?? undefined,
            previous: previous?.lockId ?? null,
            rejected,
          },
          null,
          2,
        ),
      );
      return drift ? 1 : 0;
    }
    case "rollback": {
      await own();
      await rollBack();
      console.log((await readEnvState()).current?.lockId);
      return 0;
    }
    case "clean": {
      await own();
      await rm(PATHS.cache, { recursive: true, force: true });
      return 0;
    }
  }
  console.error(USAGE);
  return 2;
}

export async function runEnvCommand(args: string[]): Promise<number> {
  try {
    return await run(args);
  } catch (err) {
    console.error(publicReason(err));
    return 1;
  } finally {
    await releaseOwnership();
  }
}
