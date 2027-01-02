import {VERSION, RESOURCE, PACKET_HEADER as PH, PACKET_ENTRY as PE, WRITE_ENTRY as WE, WORD_BYTES} from './layout.js';

export function resourceRecord(id: number, kind: number, length: number, width: number, height: number, layers: number, format: number): number[] {
  const record = new Array<number>(PE.WORDS).fill(0);
  record[PE.ID] = id; record[PE.KIND] = kind; record[PE.LENGTH] = length;
  record[PE.WIDTH] = width; record[PE.HEIGHT] = height; record[PE.LAYERS] = layers; record[PE.FORMAT] = format;
  return record;
}

export function resourcePacket(records: number[][], parts: Uint8Array[], width: number, height: number, writeAttributes?: (output: Uint32Array) => void) {
  let size = (PH.WORDS + records.length * PE.WORDS) * WORD_BYTES;
  for (const record of records) size += Math.ceil(record[PE.LENGTH] / WORD_BYTES) * WORD_BYTES;
  if (size > 0xfffffffc) throw new Error(`Prepared resource packet requires ${size} bytes; 32-bit byte offsets allow at most 4294967292 bytes. Use HWRT or reduce scene size.`);
  const result = new Uint8Array(size), header = new Uint32Array(result.buffer);
  header[PH.VERSION] = VERSION.RESOURCE_PACKET; header[PH.COUNT] = records.length; header[PH.WIDTH] = width; header[PH.HEIGHT] = height;
  let offset = (PH.WORDS + records.length * PE.WORDS) * WORD_BYTES;
  for (let i = 0; i < records.length; i++) {
    records[i][PE.BYTE_OFFSET] = offset; header.set(records[i], PH.WORDS + i * PE.WORDS);
    if (writeAttributes && records[i][PE.ID] === RESOURCE.ATTRIBUTES) {
      writeAttributes(new Uint32Array(result.buffer, offset, records[i][PE.LENGTH] / WORD_BYTES));
    } else result.set(parts[i], offset);
    offset += Math.ceil(records[i][PE.LENGTH] / WORD_BYTES) * WORD_BYTES;
  }
  return result;
}

// Incremental writes carry destination byte offsets independently of payload
// offsets. Full scene and TinyBVH request packets retain their own protocol.
export function updatePacket(records: number[][], parts: Uint8Array[], destinations: number[] = []): Uint8Array {
  let size = (PH.WORDS + records.length * WE.WORDS) * WORD_BYTES;
  for (const part of parts) size += Math.ceil(part.byteLength / WORD_BYTES) * WORD_BYTES;
  if (size > 0xfffffffc) throw new Error(`Scene update requires ${size} bytes; 32-bit resource offsets allow at most 4294967292 bytes.`);
  const result = new Uint8Array(size), words = new Uint32Array(result.buffer);
  words.set([VERSION.RESOURCE_WRITES, records.length, 0, 0]);
  let offset = (PH.WORDS + records.length * WE.WORDS) * WORD_BYTES;
  for (let i = 0; i < records.length; i++) {
    const source = records[i], at = PH.WORDS + i * WE.WORDS;
    words[at + WE.ID] = source[PE.ID]; words[at + WE.KIND] = source[PE.KIND]; words[at + WE.LENGTH] = parts[i].byteLength;
    words[at + WE.DESTINATION] = destinations[i] ?? 0;
    words[at + WE.WIDTH] = source[PE.WIDTH]; words[at + WE.HEIGHT] = source[PE.HEIGHT]; words[at + WE.FORMAT] = source[PE.FORMAT];
    words[at + WE.BYTE_OFFSET] = offset; result.set(parts[i], offset); offset += Math.ceil(parts[i].byteLength / WORD_BYTES) * WORD_BYTES;
  }
  return result;
}
