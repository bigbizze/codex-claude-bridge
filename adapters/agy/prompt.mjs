import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseImageData } from '../../image-data.mjs';
import { mapMentions } from './skills.mjs';

// Take the type from the file's magic bytes. A wrong extension would give a type that Claude later refuses.
function sniffImageType(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
}

async function imageBlock(part, cwd) {
  if (part.type === 'image') {
    const image = parseImageData(part.url);
    if (!image) throw new Error('Gemini accepts only base64 image data URLs or local images');
    return { type: 'image', mimeType: image.mimeType, data: image.data };
  }
  if (typeof part.path !== 'string' || !part.path) throw new Error('Gemini local images need a file path');
  const file = resolve(cwd, part.path);
  const bytes = await readFile(file);
  const mimeType = sniffImageType(bytes);
  if (!mimeType) throw new Error('Not a PNG, JPEG, GIF or WebP image: ' + part.path);
  return { type: 'image', mimeType, data: bytes.toString('base64') };
}

// Keep Codex's structured user item for replay. In the ACP request, a mention of a skill that agy loads becomes
// its /name. Other skills, such as Codex system and plugin skills, are expanded into the prompt.
export async function acpPrompt(input, cwd, skills, names = new Map()) {
  if (!input.length) throw new Error('Gemini needs a prompt');
  const unsupported = input.find(part => !['text', 'skill', 'image', 'localImage'].includes(part.type));
  if (unsupported) throw new Error('Gemini does not support this input type: ' + unsupported.type);

  const prompt = [];
  for (const part of input) {
    if (part.type === 'text') {
      prompt.push({ type: 'text', text: mapMentions(part.text, names) });
      continue;
    }
    if (part.type === 'image' || part.type === 'localImage') {
      prompt.push(await imageBlock(part, cwd));
      continue;
    }
    const skill = skills.find(s => s.enabled && s.name === part.name && s.path === part.path);
    if (!skill) throw new Error('Codex skill is unavailable in this workspace: ' + part.name);
    if (names.has(skill.name)) {
      const mention = '/' + names.get(skill.name);
      if (!prompt.some(block => block.type === 'text' && block.text.includes(mention))) prompt.push({ type: 'text', text: mention });
      continue;
    }
    const instructions = await readFile(skill.path, 'utf8');
    prompt.push({ type: 'text', text: '\n<skill>\n<name>' + skill.name + '</name>\n<path>' +
      skill.path + '</path>\n' + instructions + '\n</skill>\n' });
  }
  return prompt;
}
