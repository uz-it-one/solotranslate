/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * Downloads one model file: fetch -> gzip DecompressionStream (native) ->
 * preallocated buffer -> size + SHA-256 against the Remote Settings record ->
 * OPFS temp file + move (atomic). Progress is reported in compressed bytes.
 *
 * In:  { id, url, compression: "gzip", decompressedSize, decompressedHash, opfsPath }
 * Out: { id, type: "progress", received } | { id, type: "done", received } |
 *      { id, type: "error", error }
 */

async function sha256Hex(data) {
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

async function writeAtomically(opfsPath, bytes) {
  let dir = await navigator.storage.getDirectory();
  const parts = opfsPath.split("/");
  for (const part of parts.slice(0, -1)) {
    dir = await dir.getDirectoryHandle(part, { create: true });
  }
  const name = parts.at(-1);
  const tmp = await dir.getFileHandle(`${name}.part`, { create: true });
  const access = await tmp.createSyncAccessHandle();
  try {
    access.truncate(0);
    let written = 0;
    while (written < bytes.byteLength) {
      written += access.write(bytes.subarray(written), { at: written });
    }
    access.flush();
  } finally {
    access.close();
  }
  await dir.removeEntry(name).catch(() => {});
  await tmp.move(name);
}

self.onmessage = async ({ data }) => {
  const { id } = data;
  let received = 0;
  try {
    const response = await fetch(data.url, { credentials: "omit", cache: "no-store" });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} for ${data.url.split("/").at(-1)}`);
    }
    // Count compressed bytes for progress, then decompress the same stream.
    let lastReport = 0;
    const counter = new TransformStream({
      transform(chunk, controller) {
        received += chunk.byteLength;
        const now = performance.now();
        if (now - lastReport > 200) {
          lastReport = now;
          self.postMessage({ id, type: "progress", received });
        }
        controller.enqueue(chunk);
      },
    });
    let stream = response.body.pipeThrough(counter);
    if (data.compression === "gzip") {
      stream = stream.pipeThrough(new DecompressionStream("gzip"));
    }
    const out = new Uint8Array(data.decompressedSize);
    let offset = 0;
    const reader = stream.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (offset + value.byteLength > out.byteLength) {
        throw new Error("Decompressed file is larger than expected");
      }
      out.set(value, offset);
      offset += value.byteLength;
    }
    if (offset !== data.decompressedSize) {
      throw new Error(`Decompressed size mismatch: ${offset} != ${data.decompressedSize}`);
    }
    if ((await sha256Hex(out)) !== data.decompressedHash) {
      throw new Error("Decompressed file hash mismatch");
    }
    await writeAtomically(data.opfsPath, out);
    self.postMessage({ id, type: "done", received });
  } catch (error) {
    self.postMessage({ id, type: "error", received, error: String(error?.message ?? error) });
  }
};
