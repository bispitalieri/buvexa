export type GifMetadata = {
  width: number;
  height: number;
  frameDelaysMs: number[];
  loopCount: number | null;
  sizeBytes: number;
};

function requireBytes(bytes: Uint8Array, offset: number, length: number) {
  if (offset < 0 || length < 0 || offset + length > bytes.length) {
    throw new Error('Invalid GIF data');
  }
}

function skipSubBlocks(bytes: Uint8Array, offset: number) {
  while (true) {
    requireBytes(bytes, offset, 1);
    const length = bytes[offset++];
    if (length === 0) return offset;
    requireBytes(bytes, offset, length);
    offset += length;
  }
}

function littleEndianWord(bytes: Uint8Array, offset: number) {
  requireBytes(bytes, offset, 2);
  return bytes[offset] | (bytes[offset + 1] << 8);
}

export function parseGifMetadata(bytes: Uint8Array): GifMetadata {
  requireBytes(bytes, 0, 13);
  const signature = String.fromCharCode(...bytes.subarray(0, 6));
  if (signature !== 'GIF87a' && signature !== 'GIF89a') {
    throw new Error('Invalid GIF data');
  }

  const width = littleEndianWord(bytes, 6);
  const height = littleEndianWord(bytes, 8);
  if (width === 0 || height === 0) throw new Error('Invalid GIF data');

  const screenFlags = bytes[10];
  let offset = 13;
  if (screenFlags & 0x80) {
    offset += 3 * (2 ** ((screenFlags & 0x07) + 1));
    requireBytes(bytes, 0, offset);
  }

  const frameDelaysMs: number[] = [];
  let nextFrameDelayMs = 100;
  let loopCount: number | null = null;
  let foundTrailer = false;
  while (offset < bytes.length) {
    const marker = bytes[offset++];
    if (marker === 0x3b) {
      foundTrailer = true;
      break;
    }

    if (marker === 0x21) {
      requireBytes(bytes, offset, 1);
      const label = bytes[offset++];
      if (label === 0xf9) {
        requireBytes(bytes, offset, 6);
        const blockSize = bytes[offset];
        if (blockSize !== 4 || bytes[offset + 5] !== 0) {
          throw new Error('Invalid GIF data');
        }
        nextFrameDelayMs = littleEndianWord(bytes, offset + 2) * 10;
        offset += 6;
      } else if (label === 0xff) {
        requireBytes(bytes, offset, 1);
        const appHeaderSize = bytes[offset];
        requireBytes(bytes, offset + 1, appHeaderSize);
        const appName = String.fromCharCode(...bytes.subarray(offset + 1, offset + 1 + appHeaderSize));
        const subBlocksStart = offset + 1 + appHeaderSize;
        if (appName === 'NETSCAPE2.0') {
          requireBytes(bytes, subBlocksStart, 4);
          if (bytes[subBlocksStart] === 3 && bytes[subBlocksStart + 1] === 1) {
            loopCount = littleEndianWord(bytes, subBlocksStart + 2);
          }
        }
        offset = skipSubBlocks(bytes, subBlocksStart);
      } else {
        offset = skipSubBlocks(bytes, offset);
      }
      continue;
    }

    if (marker !== 0x2c) throw new Error('Invalid GIF data');
    requireBytes(bytes, offset, 9);
    const imageFlags = bytes[offset + 8];
    offset += 9;
    if (imageFlags & 0x80) {
      offset += 3 * (2 ** ((imageFlags & 0x07) + 1));
      requireBytes(bytes, 0, offset);
    }
    requireBytes(bytes, offset, 1);
    offset = skipSubBlocks(bytes, offset + 1);
    frameDelaysMs.push(nextFrameDelayMs);
    nextFrameDelayMs = 100;
  }

  if (!foundTrailer || frameDelaysMs.length === 0) throw new Error('Invalid GIF data');
  return {width, height, frameDelaysMs, loopCount, sizeBytes: bytes.byteLength};
}
