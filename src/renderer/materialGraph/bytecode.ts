// Two hot vec4s per material record. Each has an exactly representable
// integer header and three operands. Two further rows per lane hold 3..10.
export const LANES = 2, PREFIX = 3, OP_BITS = 5, SUB_BITS = 6, DEST_BITS = 4;
export const DEST_SHIFT = OP_BITS + SUB_BITS, TYPE_SHIFT = DEST_SHIFT + DEST_BITS;
// A fixed set can spend one more header bit on the destination. The
// largest possible header still fits the exact 24-bit integer range of f32.
export const DEFAULT_REGISTERS = 1 << DEST_BITS, EXTENDED_REGISTERS = DEFAULT_REGISTERS * 2;
export const typeShift = (extended: boolean) => TYPE_SHIFT + Number(extended);
export const SWIZZLE = 3, RAMP_LINEAR = 2, RAMP_EASE = 3, RAMP_SHARED = 4, SCALE_CHAIN = 11, SLOPE = 12;
export function packInstruction(record: Float32Array, lane: number, code: number[], extended = false) {
    const at = lane * 4;
    record[at] = code[0] | (code[1] << OP_BITS) | (code[2] << DEST_SHIFT) | (code[3] << typeShift(extended));
    for (let j = 0; j < PREFIX; j++) record[at + 1 + j] = code[4 + j];
    record.set(code.slice(4 + PREFIX, 4 + PREFIX + 8), (LANES + lane * 2) * 4);
}
