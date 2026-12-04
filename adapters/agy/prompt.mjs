import { readFile } from 'node:fs/promises';

// Keep Codex's structured user item for replay. Expand selected skills only in the ACP request.
export async function acpPrompt(input, cwd, call) {
  if (!input.length) throw new Error('Gemini needs a prompt');
  const unsupported = input.find(part => part.type !== 'text' && part.type !== 'skill');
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
    const skill = skills.find(s => s.enabled && s.name === part.name && s.path === part.path);
    if (!skill) throw new Error('Codex skill is unavailable in this workspace: ' + part.name);
    const instructions = await readFile(skill.path, 'utf8');
    prompt.push({ type: 'text', text: '\n<skill>\n<name>' + skill.name + '</name>\n<path>' +
      skill.path + '</path>\n' + instructions + '\n</skill>\n' });
  }
  return prompt;
}
