import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { parseImageData } from '../../image-data.mjs';

const imageTypes = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

async function imageBlock(part, cwd) {
  if (part.type === 'image') {
    const image = parseImageData(part.url);
    if (!image) throw new Error('Gemini accepts only base64 image data URLs or local images');
    return { type: 'image', mimeType: image.mimeType, data: image.data };
  }
  if (typeof part.path !== 'string' || !part.path) throw new Error('Gemini local images need a file path');
  const file = resolve(cwd, part.path);
  const mimeType = imageTypes[extname(file).toLowerCase()];
  if (!mimeType) throw new Error('Unsupported image file type: ' + part.path);
  const bytes = await readFile(file);
  if (!bytes.length) throw new Error('Image file is empty: ' + part.path);
  return { type: 'image', mimeType, data: bytes.toString('base64') };
}

// Keep Codex's structured user item for replay. Expand selected skills only in the ACP request.
export async function acpPrompt(input, cwd, call) {
  if (!input.length) throw new Error('Gemini needs a prompt');
  const unsupported = input.find(part => !['text', 'skill', 'image', 'localImage'].includes(part.type));
  if (unsupported) throw new Error('Gemini does not support this input type: ' + unsupported.type);

  const hasSkills = input.some(part => part.type === 'skill');
  const catalog = hasSkills ? await call('skills/list', { cwds: [cwd] }) : undefined;
  const skills = catalog?.data.find(entry => entry.cwd === cwd)?.skills ?? [];
  const prompt = [];
  for (const part of input) {
    if (part.type === 'text') {
      prompt.push({ type: 'text', text: part.text });
      continue;
    }
    if (part.type === 'image' || part.type === 'localImage') {
      prompt.push(await imageBlock(part, cwd));
      continue;
    }
    const skill = skills.find(s => s.enabled && s.name === part.name && s.path === part.path);
    if (!skill) throw new Error('Codex skill is unavailable in this workspace: ' + part.name);
    const instructions = await readFile(skill.path, 'utf8');
    prompt.push({ type: 'text', text: '\n<skill>\n<name>' + skill.name + '</name>\n<path>' +
      skill.path + '</path>\n' + instructions + '\n</skill>\n' });
  }
  return prompt;
}
