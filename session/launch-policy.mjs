import { resolve } from 'node:path';

const stockCommands = new Set('exec e review login logout mcp plugin app app-server remote-control completion update doctor sandbox debug apply a queue archive delete migrate-rollouts migrate-nfs-db unarchive cloud exec-server features help'.split(' '));
const valueFlags = new Set(['-m', '--model', '--image', '-i', '--enable', '--disable',
  '--add-dir', '--env', '--local-provider', '--remote-auth-token-env']);
const sandbox = { 'read-only': { type: 'readOnly', networkAccess: false },
  'workspace-write': { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
  'danger-full-access': { type: 'dangerFullAccess' } };

// The direct launch path passes profiles and other permission config to its own backend.
// Only the shared service needs them refused.
export function launchPolicy(args, { direct = false } = {}) {
  const client = [], config = {}, flags = {}, mcp = {};
  let seen = new Set();
  let invalid;
  function recordFlag(name, value) {
    if (seen.has(name)) invalid = 'Repeated launch permission flag: ' + name;
    seen.add(name);
    flags[name] = value;
  }
  let unsupported;
  let positional = false, resume = false, resumeSubcommand = false, resumeTarget = false, cwd;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      if (resumeSubcommand && i + 1 < args.length) resumeTarget = true;
      client.push(...args.slice(i));
      break;
    }
    const equals = arg.indexOf('=');
    const short = /^(-[capsC])(.+)$/.exec(arg);
    const flag = short ? short[1] : equals > 0 ? arg.slice(0, equals) : arg;
    const inline = short ? short[2].replace(/^=/, '') : equals > 0 ? arg.slice(equals + 1) : undefined;
    if (['--version', '-V', '--help', '-h', '--remote', '--cloud', '--no-daemon'].includes(flag) ||
      !positional && stockCommands.has(arg)) return { stock: true };
    if (flag === '--profile' || flag === '-p') {
      unsupported = 'Apply config profiles to the shared service or use --no-daemon';
      if (inline === undefined) i++;
      continue;
    }
    if (flag === '-c' || flag === '--config') {
      const option = inline ?? args[++i];
      if (!option) throw new Error('Missing value for ' + flag);
      const split = option.indexOf('=');
      if (split <= 0) throw new Error('Expected key=value for ' + flag);
      const key = option.slice(0, split).trim().replace(/["']/g, '');
      const value = option.slice(split + 1).trim().replace(/^(["'])(.*)\1$/, '$2');
      const server = /^mcp_servers\.([\w-]+)\.enabled$/.exec(key);
      if (key === 'sandbox_mode') config.sandbox = value;
      else if (key === 'approval_policy') config.approval = value;
      else if (server) {
        if (value !== 'true' && value !== 'false') throw new Error('Expected true or false for ' + key);
        mcp[server[1]] = value === 'true';
      } else if (/^(approval|sandbox|permission|profile|default_permissions|mcp_servers\.)/.test(key)) {
        unsupported = 'Apply ' + key + ' to the shared service or use --no-daemon';
      } else client.push(flag, option);
      continue;
    }
    if (arg === '--approve-for-me') {
      recordFlag('autoReview', true);
      continue;
    }
    if (['--yolo', '--dangerously-bypass-approvals-and-sandbox'].includes(arg)) {
      recordFlag('bypass', true);
      continue;
    }
    if (['-s','--sandbox','-a','--ask-for-approval'].includes(flag)) {
      const value = inline ?? args[++i];
      const name = flag === '-s' || flag === '--sandbox' ? 'sandbox' : 'approval';
      recordFlag(name, value);
      if (!value) throw new Error('Missing value for ' + flag);
      continue;
    }
    if (flag === '-C' || flag === '--cd') {
      const value = inline ?? args[++i];
      if (!value) throw new Error('Missing value for ' + flag);
      // The service runs in another folder, so it cannot resolve a relative path.
      cwd = resolve(value);
      client.push('-C', cwd);
      continue;
    }
    if (!positional && ['resume','fork','agents'].includes(arg)) {
      resume = true;
      resumeSubcommand = arg === 'resume';
      seen = new Set();
    } else if (resumeSubcommand && (arg === '--last' || arg === '--all' || !arg.startsWith('-'))) {
      resumeTarget = true;
    }
    client.push(arg);
    if (valueFlags.has(flag) && equals < 0 && i + 1 < args.length) client.push(args[++i]);
    else if (!arg.startsWith('-')) positional = true;
  }
  if (unsupported && !direct) throw new Error(unsupported);
  if (invalid) throw new Error(invalid);
  const { autoReview, bypass, ...dedicated } = flags;
  if (autoReview && (bypass || dedicated.sandbox || dedicated.approval)) {
    throw new Error('--approve-for-me cannot be combined with another permission flag');
  }
  if (bypass && dedicated.approval) throw new Error('--yolo cannot be combined with an approval flag');
  validatePolicy(dedicated);
  const policy = { ...config, ...dedicated };
  if (autoReview) Object.assign(policy, { sandbox: 'workspace-write', approval: 'on-request', reviewer: 'auto_review' });
  if (bypass) Object.assign(policy, { sandbox: 'danger-full-access', approval: 'never' });
  if (Object.keys(mcp).length) policy.mcp = mcp;
  validatePolicy(policy);
  // With -C, a targeted resume would lose the recorded folder of the session.
  const canAskTrust = cwd === undefined && (!resume || resumeSubcommand && !resumeTarget);
  return { client, policy, cwd, canAskTrust };
}

export function validatePolicy(policy) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy) ||
      Object.keys(policy).some(k => !['sandbox','approval','reviewer','mcp'].includes(k)) ||
      policy.mcp !== undefined && !validMcp(policy.mcp) ||
      policy.sandbox !== undefined && !Object.hasOwn(sandbox, policy.sandbox) ||
      policy.reviewer !== undefined && policy.reviewer !== 'auto_review' ||
      policy.approval !== undefined && !['on-request','never'].includes(policy.approval)) throw new Error('Invalid launch permission override');
  return { ...(policy.reviewer && { approvalsReviewer: policy.reviewer }), ...(policy.sandbox && { sandboxPolicy: sandbox[policy.sandbox] }), ...(policy.approval && { approvalPolicy: policy.approval }) };
}

function validMcp(mcp) {
  return mcp && typeof mcp === 'object' && !Array.isArray(mcp) && Object.keys(mcp).length > 0 &&
    Object.entries(mcp).every(([name, enabled]) => /^[\w-]+$/.test(name) && typeof enabled === 'boolean');
}

// The shared service loads one config for every session. A launch can only switch configured MCP servers on or off,
// and Codex applies the switch when a thread loads or when a resume has no other subscriber.
export function mcpConfig(mcp) {
  return Object.fromEntries(Object.entries(mcp ?? {}).map(([name, enabled]) => [`mcp_servers.${name}.enabled`, enabled]));
}
