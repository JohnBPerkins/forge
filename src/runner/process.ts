/** Turn a spawned process into an ExecHandle with merged, line-split output. */
import type { Subprocess } from "bun";
import type { ExecHandle, OutputLine } from "./runner";

/**
 * `proc` must be spawned with `detached: true` so it leads its own process
 * group: kill() then takes down everything it started, not just the shell,
 * which would otherwise leave children holding the output pipes open.
 */
export function execHandle(proc: Subprocess<"ignore", "pipe", "pipe">): ExecHandle {
  const queue: OutputLine[] = [];
  let wake: (() => void) | undefined;
  let open = 2;

  const pump = async (stream: ReadableStream<Uint8Array>, name: OutputLine["stream"]) => {
    const decoder = new TextDecoder();
    let buf = "";
    const push = (line: string) => {
      queue.push({ stream: name, line });
      wake?.();
    };
    for await (const chunk of stream) {
      buf += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        push(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
    }
    buf += decoder.decode();
    if (buf !== "") push(buf);
    open--;
    wake?.();
  };
  const pumped = Promise.all([pump(proc.stdout, "stdout"), pump(proc.stderr, "stderr")]);

  async function* lines(): AsyncIterable<OutputLine> {
    while (true) {
      const next = queue.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (open === 0) return;
      await new Promise<void>((r) => (wake = r));
      wake = undefined;
    }
  }

  return {
    lines: lines(),
    exited: pumped.then(() => proc.exited),
    kill: () => {
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        proc.kill("SIGKILL"); // the group is already gone
      }
    },
  };
}
