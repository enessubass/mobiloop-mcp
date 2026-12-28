import { spawn } from "cross-spawn";

export interface BootstrapCommand {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  input?: string;
}
export interface BootstrapCommandResult {
  code: number;
  output: string;
  cancelled?: boolean;
}

// Installers can spawn grandchildren. Stop the entire owned process group before rollback.
export async function runBootstrapCommand(
  options: BootstrapCommand
): Promise<BootstrapCommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: "pipe"
    });
    let output = "";
    let timedOut = false;
    let cancelled = false;
    let terminating: Promise<void> | undefined;
    const append = (data: Buffer) => {
      output = (output + data.toString()).slice(-16_384);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input);
    const terminate = () => {
      terminating ??= stopTree(child.pid);
      return terminating;
    };
    const interrupt = () => {
      cancelled = true;
      void terminate();
    };
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", interrupt);
    const timer = setTimeout(() => {
      timedOut = true;
      void terminate();
    }, options.timeoutMs ?? 600_000);
    const cleanup = () => {
      clearTimeout(timer);
      process.removeListener("SIGINT", interrupt);
      process.removeListener("SIGTERM", interrupt);
    };
    child.once("error", (error) => {
      cleanup();
      reject(error);
    });
    child.once("exit", (code) => {
      if (code !== 0) void terminate();
    });
    child.once("close", async (code) => {
      cleanup();
      if (code !== 0) await terminate();
      await terminating;
      resolve({
        code: timedOut || cancelled ? 124 : (code ?? 1),
        output,
        ...(cancelled ? { cancelled: true } : {})
      });
    });
  });
}

async function stopTree(pid: number | undefined): Promise<void> {
  if (!pid) return;
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
      killer.once("error", () => resolve());
      killer.once("close", () => resolve());
    });
    return;
  }
  const signal = (name: NodeJS.Signals) => {
    try {
      process.kill(-pid, name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  };
  signal("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 500));
  signal("SIGKILL");
}
