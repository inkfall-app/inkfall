import { open } from 'node:fs/promises';

const STRING = 8;
const ARRAY = 9;
const WIDTHS = [1, 1, 2, 2, 4, 4, 4, 1, 0, 0, 8, 8, 8];
const ARCHITECTURE_KEY = 'general.architecture';

// 只读元数据，固定大小的窗口供跨多个标量/字符串长度复用。
export async function readGgufArchitecture(path, size) {
  const file = await open(path, 'r');
  const buffer = Buffer.alloc(4096);
  let offset = 0;
  let windowStart = 0;
  let windowEnd = 0;
  let bigEndian = false;

  function skip(bytes) {
    if (bytes > size - offset) throw new RangeError('Truncated GGUF metadata');
    offset += bytes;
  }

  async function read(bytes) {
    const start = offset;
    skip(bytes);
    if (start < windowStart || offset > windowEnd) {
      const result = await file.read(buffer, 0, buffer.length, start);
      windowStart = start;
      windowEnd = start + result.bytesRead;
      if (offset > windowEnd) throw new RangeError('Truncated GGUF metadata');
    }
    return buffer.subarray(start - windowStart, offset - windowStart);
  }

  async function uint32() {
    const bytes = await read(4);
    return bigEndian ? bytes.readUInt32BE() : bytes.readUInt32LE();
  }

  async function length() {
    const bytes = await read(8);
    const value = bigEndian ? bytes.readBigUInt64BE() : bytes.readBigUInt64LE();
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('Invalid GGUF length');
    return Number(value);
  }

  async function skipValues(type, count, depth = 0) {
    const width = WIDTHS[type];
    if (width) {
      skip(width * count);
    } else if (type === STRING) {
      for (let i = 0; i < count; i++) skip(await length());
    } else if (type === ARRAY && depth < 32) {
      for (let i = 0; i < count; i++) {
        const elementType = await uint32();
        await skipValues(elementType, await length(), depth + 1);
      }
    } else {
      throw new RangeError('Invalid GGUF metadata type');
    }
  }

  try {
    if ((await read(4)).toString('ascii') !== 'GGUF') return null;
    const version = await read(4);
    bigEndian = version.readUInt32BE() === 3;
    if (!bigEndian && ![2, 3].includes(version.readUInt32LE())) return null;
    skip(8); // tensor count
    const entries = await length();
    for (let i = 0; i < entries; i++) {
      const keyLength = await length();
      if (keyLength === ARCHITECTURE_KEY.length) {
        const key = (await read(keyLength)).toString('utf8');
        if (key === ARCHITECTURE_KEY) {
          if (await uint32() !== STRING) return null;
          const valueLength = await length();
          if (valueLength > buffer.length) return null;
          return (await read(valueLength)).toString('utf8');
        }
      } else {
        skip(keyLength);
      }
      await skipValues(await uint32(), 1);
    }
    return null;
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  } finally {
    await file.close();
  }
}
