import { resolve } from 'node:path';
import { launchPolicy } from './launch-policy.mjs';

export function shimLaunch(args, enabled, interactive, defaultModel) {
  if (!enabled || !interactive) return;
  const backend = [];
  const client = [];
  let model = defaultModel;
  let explicitModel;
  let cwd;
  let resume = false;
  let resumeTarget = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') {
      if (resume && index + 1 < args.length) resumeTarget = true;
      client.push(...args.slice(index));
      break;
    }
    if (['-c', '--config', '--enable', '--disable'].includes(arg)) {
      const value = args[++index];
      if (!value) return;
      // launchPolicy resolves sandbox_mode and approval_policy with the permission flags.
      if (!['-c', '--config'].includes(arg) || !/^\s*["']?(sandbox_mode|approval_policy)["']?\s*=/.test(value)) backend.push(arg, value);
    } else if (['--yolo', '--dangerously-bypass-approvals-and-sandbox'].includes(arg)) {
      continue;
    } else if (['-m', '--model', '-C', '--cd', '-s', '--sandbox', '-a', '--ask-for-approval'].includes(arg)) {
      const value = args[++index];
      if (!value) return;
      if (['-m', '--model'].includes(arg)) { model = value; explicitModel = value; }
      else if (['-C', '--cd'].includes(arg)) {
        cwd = resolve(value);
        client.push('-C', cwd);
      }
    } else if (arg === 'resume') {
      resume = true;
      client.push(arg);
    } else if (arg === '--no-alt-screen' || (resume && !arg.startsWith('-')) ||
      (resume && ['--last', '--all'].includes(arg)) || (!arg.startsWith('-') && /\s/.test(arg))) {
      if (resume && arg !== '--no-alt-screen') resumeTarget = true;
      client.push(arg);
    } else return;
  }
  // One parser resolves permissions for both launch paths: order rules, conflicts and repeats are the same.
  const { policy } = launchPolicy(args, { direct: true });
  if (policy.sandbox) backend.push('-c', `sandbox_mode=${JSON.stringify(policy.sandbox)}`);
  if (policy.approval) backend.push('-c', `approval_policy=${JSON.stringify(policy.approval)}`);
  // client is used for the --remote TUI launch, which drops the cwd filter unless given -C.
  // Keep -C off targeted resume invocations so Codex preserves the resumed session's recorded cwd.
  if (!cwd && (!resume || !resumeTarget)) client.unshift('-C', process.cwd());
  return { backend: ['-c', `model=${JSON.stringify(model.startsWith('gemini/') ? defaultModel : model)}`, ...backend], client: resume && !explicitModel ? client : ['-m', model, ...client], cwd, explicitModel: resume ? explicitModel : undefined,
    policy: Object.keys(policy).length ? policy : undefined };
}
