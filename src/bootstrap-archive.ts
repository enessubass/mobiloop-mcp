import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import yauzl from "yauzl";

const MAX_DOWNLOAD = 256 * 1024 * 1024;
const MAX_EXTRACTED = 1024 * 1024 * 1024;

export async function downloadAndroidTools(url: string, destination: string): Promise<void> {
  const parsed = new URL(url);
  if (
    parsed.protocol !== "https:" ||
    parsed.origin !== "https://dl.google.com" ||
    !parsed.pathname.startsWith("/android/repository/") ||
    parsed.search ||
    parsed.hash
  )
    throw new Error("Only official Google Android tools downloads are permitted");
  const safeUrl = new URL(parsed.pathname, "https://dl.google.com");
  const response = await fetch(safeUrl, {
    redirect: "error",
    signal: AbortSignal.timeout(180_000)
  });
  if (!response.ok || !response.body)
    throw new Error(`Android tools download HTTP ${response.status}`);
  if (Number(response.headers.get("content-length")) > MAX_DOWNLOAD)
    throw new Error("Android tools download exceeds size limit");
  let bytes = 0;
  await pipeline(
    Readable.fromWeb(response.body as never),
    new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        callback(
          bytes > MAX_DOWNLOAD ? new Error("Android tools download exceeds size limit") : null,
          chunk
        );
      }
    }),
    createWriteStream(destination, { flags: "wx", mode: 0o600 })
  );
}

export async function extractAndroidTools(
  archive: string,
  destination: string,
  sha256: string
): Promise<void> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  if (hash.digest("hex") !== sha256)
    throw new Error("Android tools SHA-256 mismatch; archive was not extracted");
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) => {
    yauzl.open(
      archive,
      { lazyEntries: true, autoClose: true, strictFileNames: true },
      (error, file) => {
        if (error) reject(error);
        else resolve(file!);
      }
    );
  });
  await new Promise<void>((resolve, reject) => {
    const seen = new Set<string>();
    let bytes = 0;
    let entries = 0;
    const fail = (error: Error) => {
      zip.close();
      reject(error);
    };
    zip.on("error", fail);
    zip.on("end", resolve);
    zip.on("entry", (entry: yauzl.Entry) => {
      void (async () => {
        const name = entry.fileName;
        const parts = name.replace(/\/$/, "").split("/");
        const mode = entry.externalFileAttributes >>> 16;
        const kind = mode & 0o170000;
        if (
          parts[0] !== "cmdline-tools" ||
          parts.some(
            (part) =>
              !part ||
              part === "." ||
              part === ".." ||
              /[\\:]/.test(part) ||
              [...part].some((character) => character.charCodeAt(0) < 32) ||
              /[. ]$/.test(part) ||
              /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)
          ) ||
          (kind && kind !== 0o100000 && kind !== 0o040000) ||
          seen.has(name.toLowerCase())
        )
          throw new Error("Unsafe or duplicate Android archive entry");
        seen.add(name.toLowerCase());
        bytes += entry.uncompressedSize;
        if (++entries > 8192 || bytes > MAX_EXTRACTED)
          throw new Error("Android archive exceeds extraction limits");
        const target = path.join(destination, ...parts);
        if (name.endsWith("/")) await fs.mkdir(target, { recursive: true, mode: 0o700 });
        else {
          await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
          const stream = await new Promise<Readable>((yes, no) =>
            zip.openReadStream(entry, (error, value) => (error ? no(error) : yes(value!)))
          );
          await pipeline(
            stream,
            createWriteStream(target, { flags: "wx", mode: mode & 0o111 ? 0o700 : 0o600 })
          );
        }
        zip.readEntry();
      })().catch(fail);
    });
    zip.readEntry();
  });
}
