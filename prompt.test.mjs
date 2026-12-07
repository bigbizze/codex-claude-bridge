import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acpPrompt } from './adapters/agy/prompt.mjs';
import { storeInlineImages } from './image-data.mjs';

const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

test('Gemini image prompts take the type from the image bytes and refuse bad input', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-prompt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'shot.jpg'), png);
  await writeFile(join(dir, 'notes.png'), 'plain text');
  const [local] = await acpPrompt([{ type: 'localImage', path: 'shot.jpg' }], dir);
  assert.deepEqual(local, { type: 'image', mimeType: 'image/png', data: png.toString('base64') });
  const [inline] = await acpPrompt([{ type: 'image', url: 'data:IMAGE/PNG;base64,' + png.toString('base64') }], dir);
  assert.equal(inline.mimeType, 'image/png');
  for (const [part, error] of [
    [{ type: 'localImage' }, /need a file path/],
    [{ type: 'localImage', path: '' }, /need a file path/],
    [{ type: 'localImage', path: 'notes.png' }, /Not a PNG/],
    [{ type: 'image', url: 'https://example.com/a.png' }, /base64 image data URLs/],
    [{ type: 'image', url: 'data:image/png;base64,iVBO\u2003Rw0KGgo=' }, /base64 image data URLs/],
  ]) await assert.rejects(acpPrompt([part], dir), error);
});

test('inline images are saved once by content and the turn keeps only their path', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-images-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const url = 'data:image/png;base64,' + png.toString('base64');
  const [first, text, second] = storeInlineImages(dir, [{ type: 'image', url }, { type: 'text', text: 'hi' }, { type: 'image', url }]);
  assert.equal(first.type, 'localImage');
  assert.deepEqual(second, first);
  assert.deepEqual(text, { type: 'text', text: 'hi' });
  assert.deepEqual(await acpPrompt([first], dir), [{ type: 'image', mimeType: 'image/png', data: png.toString('base64') }]);
});
