// Starting a command-line tool the same way on every system (on Windows, .cmd shims need cmd.exe and its quoting).
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// On Windows, find what a command (like "claude") actually is on PATH. An .exe runs without a shell, so arguments
// (like the JSON schema) arrive untouched. Only .cmd/.bat shims (npm installs) need cmd.exe. A bare name is looked for
// on PATH only, as on other systems: Windows itself looks in the current folder first, where a file by that name may be
// anyone's. One that is meant to be there is written with its path (".\tool").
function resolveCommand(command) {
  if (process.platform !== "win32") return command;
  const exts = (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").toLowerCase().split(";").filter(Boolean);
  const hasExt = exts.includes(path.extname(command).toLowerCase());
  const dirs = path.isAbsolute(command) || command.includes("\\") || command.includes("/")
    ? [""] : (process.env.PATH || "").split(";").filter(Boolean);
  for (const dir of dirs) {
    for (const ext of hasExt ? [""] : exts) {
      const file = path.resolve(dir, command + ext);
      if (fs.existsSync(file) && fs.statSync(file).isFile()) return file;
    }
  }
  return command;
}

// cmd.exe quoting for .cmd/.bat shims: argv-style quotes, then ^-escape cmd's metacharacters twice
// (once for "cmd /c", once more for the batch file's %*). Same approach as the cross-spawn package.
const META = /([()\][%!^"`<>&|;, *?])/g;
function cmdArg(arg) {
  let s = String(arg).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
  return `"${s}"`.replace(META, "^$1").replace(META, "^$1");
}

// Whether a command can be found: a path that exists, or a name on PATH (with PATHEXT on Windows).
export function onPath(command) {
  if (!command) return false;
  const win = process.platform === "win32";
  const exts = win ? ["", ...(process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)] : [""];
  const dirs = path.isAbsolute(command) || command.includes("/") || (win && command.includes("\\"))
    ? [""] : (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const file = path.resolve(dir, command + ext);
      try { if (fs.statSync(file).isFile()) return true; } catch {}
    }
  }
  return false;
}

// With { ownGroup: true } the command leads a process group of its own (not on Windows), so killTree can end what it
// started too.
export function spawnCommand(command, args, { ownGroup = false, ...opts } = {}) {
  const file = resolveCommand(command);
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(file)) {
    const line = [file.replace(META, "^$1"), ...args.map(cmdArg)].join(" ");
    return spawn(process.env.comspec || "cmd.exe", ["/d", "/s", "/c", `"${line}"`], { ...opts, windowsVerbatimArguments: true });
  }
  if (!ownGroup || process.platform === "win32") return spawn(file, args, opts);
  return Object.assign(spawn(file, args, { ...opts, detached: true }), { ownGroup: true });
}

/**
 * Ends a command and what it started. On Windows a .cmd shim runs as cmd.exe, and ending that alone leaves the program
 * it started running: the whole tree goes (taskkill, which can only force). Elsewhere the command gets the signal, and
 * so does its whole group when it was started with { ownGroup: true }.
 */
export function killTree(child, signal = "SIGTERM") {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    const taskkill = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
    try {
      spawn(taskkill, ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => child.kill());
    } catch { child.kill(); }
    return;
  }
  try {
    if (child.ownGroup) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch { /* gone already */ }
}
