// Two hot vec4s per material record. Each has an exactly representable
// integer header and three operands. Two further rows per lane hold 3..10.
export const LANES = 2, PREFIX = 3, OP_BITS = 5, SUB_BITS = 6, DEST_BITS = 4;
export const DEST_SHIFT = OP_BITS + SUB_BITS, TYPE_SHIFT = DEST_SHIFT + DEST_BITS;
// A fixed set can spend one more header bit on the destination. The
// largest possible header still fits the exact 24-bit integer range of f32.
export const DEFAULT_REGISTERS = 1 << DEST_BITS, EXTENDED_REGISTERS = DEFAULT_REGISTERS * 2;
export const typeShift = (extended: boolean) => TYPE_SHIFT + Number(extended);
export const SWIZZLE = 3, RAMP_LINEAR = 2, RAMP_EASE = 3, RAMP_SHARED = 4, SCALE_CHAIN = 11, SLOPE = 12, MUL_ADD = 13;
// Dense vec4f instruction header layout (exact 24-bit integer range of f32):
// bits 0..4 op, 5..10 sub, 11..15 dst (0..31), 16..19 width (0..15),
// bits 20..21 extra vec4 rows (0..2), 22..23 type tag (0 other, 1 int, 2 bool, 3 color).
export const DENSE_DEST_BITS = 5, DENSE_WIDTH_SHIFT = DEST_SHIFT + DENSE_DEST_BITS;
export const DENSE_EXTRA_SHIFT = DENSE_WIDTH_SHIFT + 4, DENSE_TYPE_SHIFT = DENSE_EXTRA_SHIFT + 2;
export const DENSE_NEEDS_UV = 1, DENSE_NEEDS_NORMAL = 2, DENSE_NEEDS_FRAME = 4, DENSE_NEEDS_OPACITY = 8;
/** Shared register budget for packed optimization and tight interpreter arrays.
 * Adds two headroom slots over raw liveness so CSE can succeed without blowing up
 * private register pressure to the full 32-slot ceiling. */
export function graphRegisterBudget(maxRegisters: number, extended: boolean) {
    const cap = extended ? EXTENDED_REGISTERS : DEFAULT_REGISTERS;
    return Math.min(cap, Math.max(1, maxRegisters) + 2);
}
export function packInstruction(record: Float32Array, lane: number, code: number[], extended = false) {
    const at = lane * 4;
    record[at] = code[0] | (code[1] << OP_BITS) | (code[2] << DEST_SHIFT) | (code[3] << typeShift(extended));
    for (let j = 0; j < PREFIX; j++) record[at + 1 + j] = code[4 + j];
    record.set(code.slice(4 + PREFIX, 4 + PREFIX + 8), (LANES + lane * 2) * 4);
}
