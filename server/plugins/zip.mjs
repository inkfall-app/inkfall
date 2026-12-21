import { crc32, inflateRawSync } from 'node:zlib';
import { PluginError } from './manifest.mjs';

const END_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const DESCRIPTOR_SIGNATURE = 0x08074b50;
const MAX_RATIO = 100;
const UTF8 = 1 << 11;
const DESCRIPTOR = 1 << 3;
const filenameDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function reject(key = 'pluginZipInvalid', params) {
  throw new PluginError(key, 400, params);
}

function findEnd(zip) {
  const first = Math.max(0, zip.length - 22 - 0xffff);
  for (let offset = zip.length - 22; offset >= first; offset--) {
    if (zip.readUInt32LE(offset) === END_SIGNATURE && offset + 22 + zip.readUInt16LE(offset + 20) === zip.length) {
      return offset;
    }
  }
  reject();
}

function checkExtra(zip, start, end) {
  for (let offset = start; offset < end;) {
    if (offset + 4 > end) reject();
    if (zip.readUInt16LE(offset) === 1) reject('pluginZip64');
    offset += 4 + zip.readUInt16LE(offset + 2);
    if (offset > end) reject();
  }
}

function decodeName(bytes, flags) {
  if (!(flags & UTF8) && bytes.some((byte) => byte > 0x7f)) reject('pluginZipEncoding');
  try {
    return filenameDecoder.decode(bytes);
  } catch {
    reject('pluginZipEncoding');
  }
}

function readCentral(zip, offset, end) {
  if (offset + 46 > end || zip.readUInt32LE(offset) !== CENTRAL_SIGNATURE) reject();
  const flags = zip.readUInt16LE(offset + 8);
  const method = zip.readUInt16LE(offset + 10);
  const crc = zip.readUInt32LE(offset + 16);
  const packed = zip.readUInt32LE(offset + 20);
  const size = zip.readUInt32LE(offset + 24);
  const disk = zip.readUInt16LE(offset + 34);
  const attributes = zip.readUInt32LE(offset + 38);
  const local = zip.readUInt32LE(offset + 42);
  const nameStart = offset + 46;
  const nameEnd = nameStart + zip.readUInt16LE(offset + 28);
  const extraEnd = nameEnd + zip.readUInt16LE(offset + 30);
  const next = extraEnd + zip.readUInt16LE(offset + 32);
  if (next > end || nameStart === nameEnd) reject();
  if (flags & 1) reject('pluginZipEncrypted');
  if (disk === 0xffff || [packed, size, local].includes(0xffffffff)) reject('pluginZip64');
  if (disk !== 0) reject('pluginZipMultiDisk');
  if (method !== 0 && method !== 8) reject('pluginZipMethod', { method });
  if (flags & ~(UTF8 | DESCRIPTOR | (method === 8 ? 6 : 0))) reject();
  checkExtra(zip, nameEnd, extraEnd);
  const name = zip.subarray(nameStart, nameEnd);
  const path = decodeName(name, flags);
  const directory = path.endsWith('/');
  const type = (attributes >>> 16) & 0xf000;
  if ((type && type !== (directory ? 0x4000 : 0x8000)) || (!directory && (attributes & 0x10))) {
    reject('pluginZipFileType', { path });
  }
  if ((directory && size !== 0) || (method === 0 && packed !== size)) reject();
  return { next, flags, method, crc, packed, size, local, name, path, directory };
}

function readLocal(zip, entry, end) {
  const { local, flags, method, crc, packed, size, name } = entry;
  if (local + 30 > end || zip.readUInt32LE(local) !== LOCAL_SIGNATURE) reject();
  const nameEnd = local + 30 + zip.readUInt16LE(local + 26);
  const start = nameEnd + zip.readUInt16LE(local + 28);
  const dataEnd = start + packed;
  if (dataEnd > end || !zip.subarray(local + 30, nameEnd).equals(name)
      || zip.readUInt16LE(local + 6) !== flags || zip.readUInt16LE(local + 8) !== method) reject();
  checkExtra(zip, nameEnd, start);

  const localValues = [zip.readUInt32LE(local + 14), zip.readUInt32LE(local + 18), zip.readUInt32LE(local + 22)];
  const centralValues = [crc, packed, size];
  if (localValues.slice(1).includes(0xffffffff)) reject('pluginZip64');
  if (flags & DESCRIPTOR) {
    // 流式写入允许本地头留零。用相邻条目的边界区分带签名和不带签名的描述符。
    if (localValues.some((value, index) => value !== 0 && value !== centralValues[index])) reject();
    const descriptorSize = end - dataEnd;
    if (descriptorSize !== 12 && descriptorSize !== 16) reject();
    if (descriptorSize === 16 && zip.readUInt32LE(dataEnd) !== DESCRIPTOR_SIGNATURE) reject();
    const descriptor = end - 12;
    if (centralValues.some((value, index) => zip.readUInt32LE(descriptor + 4 * index) !== value)) reject();
  } else if (dataEnd !== end || localValues.some((value, index) => value !== centralValues[index])) {
    reject();
  }
  return zip.subarray(start, dataEnd);
}

function unpack(zip, entry, end) {
  const compressed = readLocal(zip, entry, end);
  let data = compressed;
  if (entry.method === 8) {
    let result;
    try {
      // zlib 要求上限至少为 1，零字节条目仍在下方核对实际输出长度。
      result = inflateRawSync(compressed, { maxOutputLength: Math.max(entry.size, 1), info: true });
    } catch {
      reject('pluginZipInflate', { path: entry.path });
    }
    if (result.engine.bytesWritten !== compressed.length) reject();
    data = result.buffer;
  }
  if (data.length !== entry.size || crc32(data) !== entry.crc) reject('pluginZipIntegrity', { path: entry.path });
  return data;
}

export function readZip(zip, { maxFiles, maxFileBytes, maxTotalBytes }) {
  const end = findEnd(zip);
  const disk = zip.readUInt16LE(end + 4);
  const centralDisk = zip.readUInt16LE(end + 6);
  const diskCount = zip.readUInt16LE(end + 8);
  const count = zip.readUInt16LE(end + 10);
  const centralSize = zip.readUInt32LE(end + 12);
  const centralStart = zip.readUInt32LE(end + 16);
  if ([disk, centralDisk, diskCount, count].includes(0xffff)
      || [centralSize, centralStart].includes(0xffffffff)) reject('pluginZip64');
  if (disk !== 0 || centralDisk !== 0 || diskCount !== count) reject('pluginZipMultiDisk');
  if (centralStart + centralSize !== end) reject();
  if (count < 1 || count > maxFiles) reject('pluginZipCount');

  const entries = [];
  let cursor = centralStart;
  let total = 0;
  for (let index = 0; index < count; index++) {
    const entry = readCentral(zip, cursor, end);
    if (entry.local >= centralStart) reject();
    if (entry.size > maxFileBytes) reject('pluginFileSize', { field: entry.path });
    if (entry.size > entry.packed * MAX_RATIO) reject('pluginZipRatio', { path: entry.path });
    total += entry.size;
    if (total > maxTotalBytes) reject('pluginTotalSize');
    entries.push(entry);
    cursor = entry.next;
  }
  if (cursor !== end) reject();

  // 本地记录必须连续、无重叠，且都在中央目录前。
  entries.sort((a, b) => a.local - b.local);
  if (entries[0].local !== 0) reject();
  return entries.map((entry, index) => {
    const data = unpack(zip, entry, entries[index + 1]?.local ?? centralStart);
    return [entry.path, entry.directory ? null : data];
  });
}
