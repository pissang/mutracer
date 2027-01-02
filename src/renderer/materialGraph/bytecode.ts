// Two hot vec4s per material record. Each has an exactly representable
// integer header and three operands. Two further rows per lane hold 3..10.
export const LANES = 2, PREFIX = 3, OP_BITS = 5, SUB_BITS = 6, DEST_BITS = 4;
export const DEST_SHIFT = OP_BITS + SUB_BITS, TYPE_SHIFT = DEST_SHIFT + DEST_BITS;
// The universal editor keeps 32 slots. Only closed sets that need more
// use six destination bits. Numeric result types fit in the seven remaining bits.
export const DEFAULT_REGISTERS = 1 << DEST_BITS, EXTENDED_REGISTERS = DEFAULT_REGISTERS * 2;
export const DENSE_DEST_BITS = DEST_BITS + 2, MAX_REGISTERS = 1 << DENSE_DEST_BITS;
export function registerCapacity(max: number, editing = false) {
    if (max > EXTENDED_REGISTERS) return MAX_REGISTERS;
    return editing || max > DEFAULT_REGISTERS ? EXTENDED_REGISTERS : DEFAULT_REGISTERS;
}
export const typeShift = (capacity: number) => capacity === MAX_REGISTERS ? DEST_SHIFT + DENSE_DEST_BITS
    : TYPE_SHIFT + Number(capacity === EXTENDED_REGISTERS);
export const SWIZZLE = 3, RAMP_LINEAR = 2, RAMP_EASE = 3, RAMP_SHARED = 4, SCALE_CHAIN = 11, SLOPE = 12, MUL_ADD = 13;
// Dense headers fit exactly in f32: op, sub, dst, width (1..4), extra rows, type tag.
export const DENSE_WIDTH_SHIFT = DEST_SHIFT + DENSE_DEST_BITS;
export const DENSE_EXTRA_SHIFT = DENSE_WIDTH_SHIFT + 3, DENSE_TYPE_SHIFT = DENSE_EXTRA_SHIFT + 2;
export const DENSE_NEEDS_UV = 1, DENSE_NEEDS_NORMAL = 2, DENSE_NEEDS_FRAME = 4;

// Allow two extra slots for CSE without inflating every private register array.
export function graphRegisterBudget(maxRegisters: number) {
    return Math.min(registerCapacity(maxRegisters), Math.max(1, maxRegisters) + 2);
}
export function packInstruction(record: Float32Array, lane: number, code: number[], capacity = DEFAULT_REGISTERS) {
    const at = lane * 4;
    record[at] = code[0] | (code[1] << OP_BITS) | (code[2] << DEST_SHIFT) | (code[3] << typeShift(capacity));
    for (let j = 0; j < PREFIX; j++) record[at + 1 + j] = code[4 + j];
    record.set(code.slice(4 + PREFIX, 4 + PREFIX + 8), (LANES + lane * 2) * 4);
}
