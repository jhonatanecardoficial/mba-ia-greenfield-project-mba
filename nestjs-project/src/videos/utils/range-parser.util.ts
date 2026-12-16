import { InvalidRangeException } from '../../common/exceptions/domain.exception';

export interface ByteRange {
  start: number;
  end: number;
}

const RANGE_HEADER_REGEX = /^bytes=(\d*)-(\d*)$/;

export function parseByteRange(
  rangeHeader: string,
  totalSize: number,
  defaultChunkBytes: number,
): ByteRange {
  if (!Number.isFinite(totalSize) || totalSize <= 0) {
    throw new InvalidRangeException(totalSize > 0 ? totalSize : undefined);
  }

  const normalized = rangeHeader.trim();
  const match = RANGE_HEADER_REGEX.exec(normalized);
  if (!match) {
    throw new InvalidRangeException(totalSize);
  }

  const [, rawStart, rawEnd] = match;
  if (rawStart === '' && rawEnd === '') {
    throw new InvalidRangeException(totalSize);
  }

  // Suffix byte-range: bytes=-<suffixLength>
  if (rawStart === '') {
    const suffixLength = Number(rawEnd);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      throw new InvalidRangeException(totalSize);
    }
    const start = Math.max(0, totalSize - suffixLength);
    return { start, end: totalSize - 1 };
  }

  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
    throw new InvalidRangeException(totalSize);
  }

  // Open-ended byte-range: bytes=<start>- (capped to defaultChunkBytes)
  if (rawEnd === '') {
    const end = Math.min(start + defaultChunkBytes - 1, totalSize - 1);
    return { start, end };
  }

  const requestedEnd = Number(rawEnd);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) {
    throw new InvalidRangeException(totalSize);
  }

  const end = Math.min(requestedEnd, totalSize - 1);
  return { start, end };
}
