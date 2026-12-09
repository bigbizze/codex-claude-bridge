// Codex sends a message between agents as an `agent_message` input item. Its
// header is plain text. The payload is in `encrypted_content`, which holds
// Fernet ciphertext only OpenAI can read when an OpenAI model wrote it, and
// plain text when Claude wrote it.
const fernet = /^gAAAAA[A-Za-z0-9_-]+=*$/;
export function agentMessageText(parts) {
  return parts.map(part => {
    if (part.kind === 'text') return part.text;
    const value = part.kind === 'opaque' ? part.value : undefined;
    if (value?.type === 'encrypted_content' && typeof value.encrypted_content === 'string') {
      return fernet.test(value.encrypted_content) ? '[This message payload is encrypted for OpenAI models and cannot be read here.]' : value.encrypted_content;
    }
    throw new Error(`Unsupported agent message content: ${value?.type || part.kind}`);
  }).join('');
}
