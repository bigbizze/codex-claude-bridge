import { create, createFileRegistry, fromBinary } from '@bufbuild/protobuf';
import { BinaryReader } from '@bufbuild/protobuf/wire';
import { FileDescriptorProtoSchema, FileDescriptorSetSchema } from '@bufbuild/protobuf/wkt';
import { isDeepStrictEqual } from 'node:util';
import fields from './fields.json' with { type: 'json' };

function extractFile(bytes, name) {
  const encoded = Buffer.from(name);
  const size = encoded.length;
  const prefix = size < 128 ? [10, size] : [10, (size & 127) | 128, size >> 7];
  const needle = Buffer.concat([Buffer.from(prefix), encoded]);
  for (let start = bytes.indexOf(needle); start >= 0; start = bytes.indexOf(needle, start + 1)) {
    const reader = new BinaryReader(bytes.subarray(start));
    let last = 0;
    let end = 0;
    try {
      while (reader.pos < reader.len) {
        const [number, wire] = reader.tag();
        if (number < last || number > 14 || (number === last && [1, 2, 8, 9, 12, 14].includes(number))) break;
        reader.skip(wire, number);
        end = reader.pos;
        last = number;
      }
    } catch {}
    try {
      const file = fromBinary(FileDescriptorProtoSchema, bytes.subarray(start, start + end));
      if (file.name === name && file.messageType.length) return file;
    } catch {}
  }
  throw new Error('Missing embedded protobuf descriptor: ' + name);
}

export function verifyDescriptors(bytes) {
  const messages = new Map();
  const enums = new Map();
  function collect(prefix, scope) {
    for (const message of scope.messageType ?? scope.nestedType) {
      const name = prefix + '.' + message.name;
      messages.set(name, message);
      collect(name, message);
    }
    for (const entry of scope.enumType) enums.set(prefix + '.' + entry.name, entry);
  }
  const files = [...Object.values(fields.messages), ...Object.values(fields.enums)].map(type => type.file);
  for (const name of new Set(files)) {
    const file = extractFile(bytes, name);
    collect('.' + file.package, file);
  }
  for (const [name, definition] of Object.entries(fields.messages)) {
    for (const [field, expected] of Object.entries(definition.fields)) {
      const actual = messages.get(name)?.field.find(item => item.name === field);
      if (!actual || !isDeepStrictEqual([actual.number, actual.type, actual.label, actual.typeName ?? ''], expected)) {
        throw new Error('Incompatible protobuf field: ' + name + '.' + field);
      }
    }
  }
  for (const [name, definition] of Object.entries(fields.enums)) {
    for (const [value, number] of Object.entries(definition.values)) {
      if (enums.get(name)?.value.find(item => item.name === value)?.number !== number) {
        throw new Error('Incompatible protobuf enum: ' + name + '.' + value);
      }
    }
  }
}

const localName = name => name.slice(1).replaceAll('.', '_');
const messageType = Object.entries(fields.messages).map(([name, definition]) => ({
  name: localName(name),
  field: Object.entries(definition.fields).map(([name, [number, type, label, target]]) => ({
    name, number, type, label, ...(target ? { typeName: '.bridge.' + localName(target) } : {}),
  })),
}));
const enumType = Object.entries(fields.enums).map(([name, definition]) => ({
  name: localName(name), value: [{ name: localName(name) + '_ZERO', number: 0 },
    ...Object.entries(definition.values).map(([name, number]) => ({ name, number }))],
}));
const registry = createFileRegistry(create(FileDescriptorSetSchema, { file: [{
  name: 'bridge/agy-wire.proto', package: 'bridge', syntax: 'proto3', messageType, enumType,
}] }));
export const stepSchema = registry.getMessage('bridge.gemini_coder_Step');
export const metadataSchema = registry.getMessage('bridge.exa_cortex_pb_CortexStepMetadata');
export const generationSchema = registry.getMessage('bridge.exa_cortex_pb_CortexStepGeneratorMetadata');
export const stepTypes = fields.enums['.exa.cortex_pb.CortexStepType'].values;
export const statuses = fields.enums['.exa.cortex_pb.CortexStepStatus'].values;
