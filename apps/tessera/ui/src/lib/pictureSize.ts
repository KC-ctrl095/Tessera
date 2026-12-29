/**
 * A picture's width and height, read from the first bytes of its data: URL, so that a message has its shape before the
 * picture is drawn. Not told by them (another kind of file, a header longer than what is looked at) it is known once the
 * browser has the picture.
 */
export function pictureSize(src: string): [number, number] | undefined {
  try {
    const from = src.indexOf(",") + 1, bytes = Uint8Array.from(atob(src.slice(from, from + 65536)), (c) => c.charCodeAt(0)), b = new DataView(bytes.buffer);
    const size = (w: number, h: number): [number, number] | undefined => (w > 0 && h > 0 ? [w, h] : undefined);
    switch (b.getUint32(0)) {
      case 0x89504e47: return size(b.getUint32(16), b.getUint32(20)); // PNG
      case 0x47494638: return size(b.getUint16(6, true), b.getUint16(8, true)); // GIF
      case 0x52494646: // WebP, of three kinds
        if (bytes[15] === 0x58) return size(1 + (b.getUint32(24, true) & 0xffffff), 1 + (b.getUint32(26, true) >>> 8));
        if (bytes[15] === 0x20) return size(b.getUint16(26, true) & 0x3fff, b.getUint16(28, true) & 0x3fff);
        return size(1 + (b.getUint32(21, true) & 0x3fff), 1 + ((b.getUint32(21, true) >>> 14) & 0x3fff));
    }
    // JPEG: past the notes before it, to the part that says how the picture is stored.
    for (let i = 2; bytes[0] === 0xff && bytes[1] === 0xd8; i += 2 + b.getUint16(i + 2)) {
      const kind = bytes[i + 1];
      if (kind >= 0xc0 && kind <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(kind)) return size(b.getUint16(i + 7), b.getUint16(i + 5));
    }
  } catch { /* cut off, or not a picture */ }
  return undefined;
}
