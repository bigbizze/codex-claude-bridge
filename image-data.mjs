import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Save inline images as files named by their content and refer to them by path.
// Saved turn state then holds a path, and checkpoints stay small. Gemini reads
// the file, and agy keeps the bytes for history export.
export function storeInlineImages(dir, input) {
  return input.map(part => {
    const image = part.type === 'image' && parseImageData(part.url);
    if (!image) return part;
    const folder = join(dir, 'images');
    const path = join(folder, createHash('sha256').update(image.bytes).digest('hex') + '.' + image.mimeType.slice(6));
    if (!existsSync(path)) {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const tmp = join(folder, randomUUID() + '.tmp');
      writeFileSync(tmp, image.bytes, { mode: 0o600, flush: true });
      renameSync(tmp, path);
    }
    return { type: 'localImage', path };
  });
}

// Parse a base64 image data URL. Return null for any other value, an empty payload, or invalid base64.
export function parseImageData(url) {
  const match = /^data:(image\/[\w.+-]+);base64,([A-Za-z0-9+/= \t\r\n]+)$/i.exec(typeof url === 'string' ? url : '');
  const data = match?.[2].replace(/[ \t\r\n]+/g, '');
  const bytes = data ? Buffer.from(data, 'base64') : null;
  if (!bytes?.length || bytes.toString('base64') !== data) return null;
  return { mimeType: match[1].toLowerCase(), data, bytes };
}
