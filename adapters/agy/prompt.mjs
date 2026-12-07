import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';

const imageTypes = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

async function imageBlock(part) {
  if (part.type === 'image') {
    const match = /^data:([^;,]+);base64,(.*)$/s.exec(part.url);
    if (!match) throw new Error('Gemini accepts only inline or local images');
    return { type: 'image', mimeType: match[1], data: match[2] };
  }
  const mimeType = imageTypes[extname(part.path).toLowerCase()];
  if (!mimeType) throw new Error('Unsupported image file type: ' + part.path);
  return { type: 'image', mimeType, data: (await readFile(part.path)).toString('base64') };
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
      prompt.push(await imageBlock(part));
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
