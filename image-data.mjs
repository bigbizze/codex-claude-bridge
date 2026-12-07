// Parse a base64 image data URL. Return null for any other value, an empty payload, or invalid base64.
export function parseImageData(url) {
  const match = /^data:(image\/[\w.+-]+);base64,([A-Za-z0-9+/= \t\r\n]+)$/i.exec(typeof url === 'string' ? url : '');
  const data = match?.[2].replace(/[ \t\r\n]+/g, '');
  const bytes = data ? Buffer.from(data, 'base64') : null;
  if (!bytes?.length || bytes.toString('base64') !== data) return null;
  return { mimeType: match[1].toLowerCase(), data, bytes };
}
