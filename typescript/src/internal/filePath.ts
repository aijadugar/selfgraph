import { readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, parse, resolve } from "node:path";
import { SelfGraphError } from "../errors.js";
import { Lazy } from "./lazy.js";
import { loadOptional } from "./optional.js";

/** Resolve an existing path to the platform's canonical spelling. @param path (string): the path. @return (string): the canonical path, expanding Windows short names. */
export function realPath(path: string): string {
  return process.platform === "win32" ? realpathSync.native(path) : realpathSync(path);
}

/** Resolve the symlinks of a path whose file or last folders need not exist yet. @param path (string): the absolute path. @param open (readonly string[]): the links being followed, so a loop ends. @return (string): the canonical path. */
export function realTarget(path: string, open: readonly string[] = []): string {
  try {
    return realpathSync.native(path);
  } catch (exc) {
    if ((exc as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) return path;
  }
  const parent = realTarget(dirname(path), open);
  const real = join(parent, basename(path));
  if (open.includes(real)) return real;
  let target: string;
  try {
    target = readlinkSync(real);
  } catch {
    return real;
  }
  const { root } = parse(target);
  const parts = target.slice(root.length).split(process.platform === "win32" ? /[\\/]/ : "/");
  return parts.reduce(
    (at, part) => (part === ".." ? dirname(at) : realTarget(join(at, part), [...open, real])),
    resolve(parent, root),
  );
}

export const descriptorPath = new Lazy<(fd: number) => string>(async () => {
  if (process.platform !== "darwin" && process.platform !== "win32") {
    return (fd) => realpathSync(`/proc/self/fd/${fd}`);
  }
  const { default: koffi } = await loadOptional<typeof import("koffi")>(
    "koffi",
    "reading files inside one folder only, as MCP does, on macOS and Windows needs 'koffi'; npm install koffi",
    SelfGraphError,
  );
  if (process.platform === "darwin") {
    const fcntl = koffi.load("/usr/lib/libSystem.B.dylib").func("int fcntl(int fd, int command, ...)");
    return (fd) => {
      const buffer = Buffer.alloc(1024);
      if (fcntl(fd, 50, "void *", buffer) < 0) throw new Error("cannot resolve the open file");
      return buffer.subarray(0, buffer.indexOf(0)).toString("utf8");
    };
  }
  const handle = koffi.load(null).func("void *uv_get_osfhandle(int fd)");
  const kernel = koffi.load("kernel32.dll");
  const lastError = kernel.func("uint32_t __stdcall GetLastError(void)");
  const resolve = kernel.func(
    "uint32_t __stdcall GetFinalPathNameByHandleW(void *handle, _Out_ char16_t *path, uint32_t length, uint32_t flags)",
  );
  return (fd) => {
    const buffer = Buffer.alloc(65536);
    const length = resolve(handle(fd), buffer, buffer.length / 2, 0) as number;
    if (length === 0 || length >= buffer.length / 2)
      throw new Error(`cannot resolve the open file (Windows error ${lastError()})`);
    const path = buffer.subarray(0, length * 2).toString("utf16le");
    if (path.startsWith("\\\\?\\UNC\\")) return "\\\\" + path.slice(8);
    return path.startsWith("\\\\?\\") ? path.slice(4) : path;
  };
});
