import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { RequestError } from './http.mjs';

// Keep provider thinking signatures in encrypted Responses items, including across resume.
export function createCodec(key) {
  function encrypt(value) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const bytes = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64url');
  }
  function decrypt(sealed) {
    const bytes = Buffer.from(sealed, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]));
  }
  return {
    sealPart(value, address) { return encrypt({ address, value }); },
    openPart(sealed, address) {
      const part = decrypt(sealed);
      if (part.address !== address) throw new RequestError('Provider state belongs to another part');
      return part.value;
    },
    seal(block, model, progress = undefined) {
      return 'pi1.' + encrypt({ model, block, progress });
    },
    open(value) {
      try {
        if (!value?.startsWith('pi1.')) throw new Error();
        const data = decrypt(value.slice(4));
        if (typeof data.model !== 'string' || data.block?.type !== 'thinking') throw new Error();
        return data;
      } catch { throw new RequestError('Cannot restore this reasoning item. Use the original bridge key, or start a new conversation.'); }
    },
  };
}
