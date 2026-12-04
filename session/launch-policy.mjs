const stockCommands = new Set('exec e review login logout mcp plugin app-server remote-control completion update doctor sandbox debug apply a queue archive delete migrate-rollouts migrate-nfs-db unarchive cloud exec-server features help'.split(' '));
const valueFlags = new Set(['-m', '--model', '-C', '--cd', '--image', '-i', '-c', '--config', '--enable', '--disable',
  '--profile', '-p', '--add-dir', '--env', '--local-provider', '--remote-auth-token-env']);
const sandbox = { 'read-only': { type: 'readOnly', networkAccess: false },
  'workspace-write': { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
  'danger-full-access': { type: 'dangerFullAccess' } };

export function launchPolicy(args) {
  const client = [], policy = {};
  let positional = false, resume = false, explicitCwd = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') { client.push(...args.slice(i)); break; }
    const equals = arg.indexOf('=');
    const flag = equals > 0 ? arg.slice(0, equals) : arg;
    if (['--version', '-V', '--help', '-h', '--remote', '--cloud', '--no-daemon'].includes(flag) ||
      !positional && stockCommands.has(arg)) return { stock: true };
    if (['--yolo', '--dangerously-bypass-approvals-and-sandbox'].includes(arg)) {
      policy.sandbox = 'danger-full-access'; policy.approval = 'never'; continue;
    }
    if (['-s','--sandbox','-a','--ask-for-approval'].includes(flag)) {
      const value = equals > 0 ? arg.slice(equals + 1) : args[++i];
      if (flag === '-s' || flag === '--sandbox') policy.sandbox = value;
      else policy.approval = value;
      if (!value) throw new Error('Missing value for ' + flag);
      continue;
    }
    if (!positional && ['resume','fork','agents'].includes(arg)) resume = true;
    if (flag === '-C' || flag === '--cd') explicitCwd = true;
    client.push(arg);
    if (valueFlags.has(flag) && equals < 0 && i + 1 < args.length) client.push(args[++i]);
    else if (!arg.startsWith('-')) positional = true;
  }
  validatePolicy(policy);
  if (!resume && !explicitCwd) client.unshift('-C', process.cwd());
  return { client, policy };
}

export function validatePolicy(policy) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy) ||
      Object.keys(policy).some(k => !['sandbox','approval'].includes(k)) ||
      policy.sandbox !== undefined && !Object.hasOwn(sandbox, policy.sandbox) ||
      policy.approval !== undefined && !['on-request','never'].includes(policy.approval)) throw new Error('Invalid launch permission override');
  return { ...(policy.sandbox && { sandboxPolicy: sandbox[policy.sandbox] }), ...(policy.approval && { approvalPolicy: policy.approval }) };
}
