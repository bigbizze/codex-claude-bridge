import { resolve } from 'node:path';

export function shimLaunch(args, enabled, interactive, defaultModel) {
  if (!enabled || !interactive) return;
  const backend = [];
  const client = [];
  let model = defaultModel;
  let explicitModel;
  let cwd;
  let resume = false;
  const policy = {};
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') {
      client.push(...args.slice(index));
      break;
    }
    if (['-c', '--config', '--enable', '--disable'].includes(arg)) {
      if (!args[index + 1]) return;
      backend.push(arg, args[++index]);
    } else if (['--yolo', '--dangerously-bypass-approvals-and-sandbox'].includes(arg)) {
      backend.push('-c', 'sandbox_mode="danger-full-access"', '-c', 'approval_policy="never"');
      Object.assign(policy, { sandbox: 'danger-full-access', approval: 'never' });
    } else if (['-m', '--model', '-C', '--cd', '-s', '--sandbox', '-a', '--ask-for-approval'].includes(arg)) {
      const value = args[++index];
      if (!value) return;
      if (['-m', '--model'].includes(arg)) { model = value; explicitModel = value; }
      else if (['-C', '--cd'].includes(arg)) {
        cwd = resolve(value);
        client.push('-C', cwd);
      } else {
        const key = ['-s', '--sandbox'].includes(arg) ? 'sandbox_mode' : 'approval_policy';
        backend.push('-c', `${key}=${JSON.stringify(value)}`);
        policy[key === 'sandbox_mode' ? 'sandbox' : 'approval'] = value;
      }
    } else if (arg === 'resume') {
      resume = true;
      client.push(arg);
    } else if (arg === '--no-alt-screen' || (resume && !arg.startsWith('-')) ||
      (resume && ['--last', '--all'].includes(arg)) || (!arg.startsWith('-') && /\s/.test(arg))) client.push(arg);
    else return;
  }
  return { backend: ['-c', `model=${JSON.stringify(model.startsWith('gemini/') ? defaultModel : model)}`, ...backend], client: resume && !explicitModel ? client : ['-m', model, ...client], cwd, explicitModel: resume ? explicitModel : undefined,
    policy: Object.keys(policy).length ? policy : undefined };
}
