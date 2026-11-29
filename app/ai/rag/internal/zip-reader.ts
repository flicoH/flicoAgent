import { inflateRawSync } from 'node:zlib';

export interface ZipEntry {
  name: string;
  compressedSize: number;
  uncompressedSize: number;
  compressionMethod: number;
  data: Buffer;
}

export interface ZipReadOptions {
  /** 最大允许条目数，默认 512 */
  maxEntries?: number;
  /** 单条目最大解压字节数，默认 20MB */
  maxEntryBytes?: number;
  /** 全部条目累计最大解压字节数，默认 50MB */
  maxTotalBytes?: number;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_FILE_SIGNATURE = 0x04034b50;

const DEFAULT_MAX_ENTRIES = 512;
const DEFAULT_MAX_ENTRY_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 50 * 1024 * 1024;

function isSafeZipEntryName(name: string): boolean {
  if (!name || name.startsWith('/') || name.startsWith('\\') || name.includes('\0')) {
    return false;
  }
  const normalized = name.replace(/\\/g, '/');
  const segments = normalized.split('/');
  return !segments.some(seg => seg === '..');
}

function findEocdOffset(buffer: Buffer): number {
  const minOffset = Math.max(0, buffer.length - 65557);
  for (let offset = buffer.length - 22; offset >= minOffset; offset--) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      return offset;
    }
  }
  return -1;
}

/**
 * 零依赖纯 Node.js ZIP 容器读取器（基于 node:zlib）
 * 用于安全解析 .docx / .xlsx 等 OOXML 文档，内置防 ZIP 炸弹与路径穿越校验。
 */
export function readZipEntries(buffer: Buffer, options: ZipReadOptions = {}): Map<string, ZipEntry> {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw new Error('Invalid ZIP archive: buffer too small');
  }

  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;

  const eocdOffset = findEocdOffset(buffer);
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP archive: missing end of central directory');
  }

  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buffer.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (entryCount > maxEntries) {
    throw new Error(`ZIP archive exceeds maximum entry limit (${maxEntries})`);
  }
  if (centralDirOffset + centralDirSize > buffer.length) {
    throw new Error('Invalid ZIP archive: central directory out of bounds');
  }

  const entries = new Map<string, ZipEntry>();
  let cursor = centralDirOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CENTRAL_DIR_SIGNATURE) {
      throw new Error('Invalid ZIP archive: malformed central directory entry');
    }

    const compressionMethod = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const fileNameLength = buffer.readUInt16LE(cursor + 28);
    const extraFieldLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + fileNameLength;
    if (nameEnd > buffer.length) {
      throw new Error('Invalid ZIP archive: entry name out of bounds');
    }
    const rawName = buffer.toString('utf8', nameStart, nameEnd);
    cursor = nameEnd + extraFieldLength + commentLength;

    if (!isSafeZipEntryName(rawName)) {
      throw new Error(`Unsafe ZIP entry path "${rawName}"`);
    }
    const name = rawName.replace(/\\/g, '/');
    if (name.endsWith('/')) {
      continue;
    }

    if (uncompressedSize > maxEntryBytes) {
      throw new Error(`ZIP entry "${name}" exceeds maximum size (${maxEntryBytes} bytes)`);
    }

    if (localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(localHeaderOffset) !== LOCAL_FILE_SIGNATURE) {
      throw new Error(`Invalid ZIP archive: malformed local header for "${name}"`);
    }

    const localNameLength = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.length) {
      throw new Error(`Invalid ZIP archive: compressed data out of bounds for "${name}"`);
    }

    const compressedSlice = buffer.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (compressionMethod === 0) {
      if (compressedSlice.length > maxEntryBytes) {
        throw new Error(`ZIP entry "${name}" exceeds maximum size (${maxEntryBytes} bytes)`);
      }
      data = Buffer.from(compressedSlice);
    } else if (compressionMethod === 8) {
      try {
        data = inflateRawSync(compressedSlice, { maxOutputLength: maxEntryBytes });
      } catch (error) {
        throw new Error(`Failed to inflate ZIP entry "${name}": ${error instanceof Error ? error.message : String(error)}`);
      }
    } else {
      throw new Error(`Unsupported ZIP compression method (${compressionMethod}) for "${name}"`);
    }

    totalUncompressed += data.length;
    if (totalUncompressed > maxTotalBytes) {
      throw new Error(`ZIP archive exceeds total uncompressed limit (${maxTotalBytes} bytes)`);
    }

    entries.set(name, {
      name,
      compressedSize,
      uncompressedSize: data.length,
      compressionMethod,
      data,
    });
  }

  return entries;
}
