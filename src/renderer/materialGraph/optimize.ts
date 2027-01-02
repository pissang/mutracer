import {GraphOp as Op, GRAPH_INSTRUCTION_FLOATS as stride, OperandKind, operandCode, operandKind} from './interpreter.js';
import {graphTerminals} from './ir.js';
import {RAMP_SHARED, SWIZZLE, RAMP_LINEAR, RAMP_EASE, SCALE_CHAIN, SLOPE, MUL_ADD} from './bytecode.js';

const reg = (code: number) => code >= 0 && operandKind(code) === OperandKind.Register;
const param = (code: number) => code >= 0 && operandKind(code) === OperandKind.Parameter;
const reference = (id: number, w: number) => operandCode(OperandKind.Register, id, 0, w);
type Slots = (number[] | Float32Array)[];

// Compare the uploaded f32s for every instance. Preserve signed zero and
// never infer identities from approximate or nonfinite values.
function parameters(slots: Slots, bases: number[]) {
    const cache = new Map<number, number>(), seen = new Map<string, number>();
    return (code: number) => {
        if (!param(code)) return code;
        const cached = cache.get(code);
        if (cached !== undefined) return cached;
        const w = code & 7;
        let key = String(w);
        for (const base of bases) {
            const slot = slots[base + (code >> 8)];
            if (!Array.isArray(slot)) return code;
            for (let i = 0; i < w; i++) {
                const x = Math.fround(slot[i]);
                if (!Number.isFinite(x)) return code;
                key += '/' + (x === 0 && 1 / x < 0 ? '-0' : String(x));
            }
        }
        const value = seen.get(key) ?? code;
        seen.set(key, value);
        cache.set(code, value);
        return value;
    };
}

function constant(code: number, slots: Slots, bases: number[]) {
    if (!param(code) || (code & 7) !== 1) return NaN;
    let value = NaN;
    for (const base of bases) {
        const slot = slots[base + (code >> 8)];
        if (!Array.isArray(slot)) return NaN;
        const x = Math.fround(slot[0]);
        if (base !== bases[0] && x !== value) return NaN;
        value = x;
    }
    return value;
}

// Use sub-operations of families already present, so parameter edits never
// require a new shader. In particular, scalar luminance still performs the
// original dot product. Never cancel floating point operations such as x + 0.
function rewrite(r: number[], rows: number[][], slots: Slots, bases: number[], simplify: boolean) {
    const [op, sub, , type, x, y, z] = r, w = type & 15;
    const source = (code: number) => reg(code) ? rows[code >> 8] : undefined;
    const a = source(x), b = source(y), c = source(z);
    const replace = (variant: number, args: number[]) => {
        r[1] = variant;
        for (let i = 4; i < stride; i++) r[i] = args[i - 4] ?? -1;
    };
    if (op === Op.Copy && sub === 0 && (type >> 4) !== 1 && (type >> 4) !== 2 && (x & 7) === w) return x;
    if (simplify && op === Op.Unary && sub === 0 && a && a[0] === Op.Unary && a[1] === 0) return x;
    if (simplify && op === Op.If && z === r[7] && (z & 7) === w) return z;
    if (op === Op.Extract && a && a[0] === Op.Luminance) {
        const index = constant(y, slots, bases);
        if (index >= 0 && index < 3 && (a[3] & 15) >= 3) {
            r[0] = Op.Luminance;
            replace(0, [a[4], a[5]]);
        }
    }
    if (op === Op.Combine && sub === 1 && a && b && c) {
        const scaled = b[0] === Op.Binary && b[1] === 2 && (b[5] & 7) === 1;
        const mid = scaled ? source(b[4]) : b;
        if (mid && a[0] === Op.Extract && mid[0] === Op.Extract && c[0] === Op.Extract
            && a[4] === mid[4] && mid[4] === c[4]) {
            const i = constant(a[5], slots, bases), j = constant(mid[5], slots, bases), k = constant(c[5], slots, bases);
            if ([i, j, k].every(n => n >= 0 && n < 3 && n === Math.trunc(n))) {
                if (simplify && !scaled && i === 0 && j === 1 && k === 2 && (a[4] & 7) === 3) return a[4];
                replace(SWIZZLE + i + 3 * j + 9 * k + (scaled ? 27 : 0), [a[4], scaled ? b[5] : -1]);
            }
        }
    }
    if (op === Op.Mix && c && (c[0] === Op.Clamp || c[0] === Op.Smoothstep) && (c[3] & 15) === 1) {
        const t = source(c[4]);
        if (t && t[0] === Op.Remap && t[1] === 0 && (t[3] & 15) === 1) {
            r[0] = Op.Remap;
            // Canonical operands agree for every instance of this program.
            if (c[0] === Op.Clamp && t[7] === c[5] && t[8] === c[6])
                replace(RAMP_SHARED, [t[4], t[5], t[6], t[7], t[8], x, y]);
            else replace(c[0] === Op.Clamp ? RAMP_LINEAR : RAMP_EASE, [t[4], t[5], t[6], t[7], t[8], c[5], c[6], x, y]);
        }
    }
    if (op === Op.Binary && sub === 2) {
        if (a && a[0] === Op.Binary && a[1] === 2 && a[3] === type)
            replace(SCALE_CHAIN, [a[4], a[5], y]);
        else if (b && b[0] === Op.Binary && b[1] === 1 && (b[3] & 15) === 1 && w === 3)
            replace(SLOPE, [x, b[4], b[5]]);
    }
    if (op === Op.Binary && sub === 0) {
        if (a && a[0] === Op.Binary && a[1] === 2 && a[3] === type)
            replace(MUL_ADD, [a[4], a[5], y]);
        else if (b && b[0] === Op.Binary && b[1] === 2 && b[3] === type)
            replace(MUL_ADD, [b[4], b[5], x]);
    }
    return -1;
}

// Fuse single-use `fractal3d + scalar` into fractal's unused pivot slot (a[6]).
// Runs only after virtual SSA construction so shared noise calls are never duplicated.
function fuseFractalOffsets(rows: number[][]) {
    const uses = new Int32Array(rows.length);
    for (let i = 0; i < rows.length; i++)
        for (let j = 4; j < stride; j++) if (reg(rows[i][j])) uses[rows[i][j] >> 8]++;
    for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        if (r[0] !== Op.Binary || r[1] !== 0) continue;
        const x = r[4], y = r[5];
        const a = reg(x) && uses[x >> 8] === 1 ? rows[x >> 8] : undefined;
        const b = reg(y) && uses[y >> 8] === 1 ? rows[y >> 8] : undefined;
        if (a && a[0] === Op.Noise && a[1] === 2 && a[6] < 0 && a[3] === r[3] && (y & 7) === 1) {
            const fused = a.slice(); fused[6] = y;
            rows[i] = fused;
        } else if (b && b[0] === Op.Noise && b[1] === 2 && b[6] < 0 && b[3] === r[3] && (x & 7) === 1) {
            const fused = b.slice(); fused[6] = x;
            rows[i] = fused;
        }
    }
}

// Assign virtual values before rewriting. A physical slot can be overwritten
// between two reads of the same slot number. Only live values survive packing.
export function optimizeEntry(code: number[], slots: Slots, bases: number[], limit: number, terminal = -1) {
    if (!bases.length) return code;
    // Sharing can extend a lifetime past the original register budget.
    // Retry local rewrites without merging distant values before falling back.
    return lower(code, slots, bases, limit, terminal, true, true)
        ?? lower(code, slots, bases, limit, terminal, true, false)
        ?? lower(code, slots, bases, limit, terminal, false, false) ?? code;
}

function lower(code: number[], slots: Slots, bases: number[], limit: number, terminal: number, share: boolean, simplify: boolean) {
    const canonical = parameters(slots, bases);
    const rows: number[][] = [], values: number[] = [], seen = new Map<string, number>();
    for (let at = 0; at < code.length; at += stride) {
        const r = code.slice(at, at + stride);
        for (let i = 4; i < stride; i++) r[i] = reg(r[i]) ? values[r[i] >> 8] : canonical(r[i]);
        if (r[0] === Op.Store) {
            if (terminal < 0 || r[1] === terminal) rows.push(r);
            continue;
        }
        const alias = rewrite(r, rows, slots, bases, simplify);
        const key = r[0] + '/' + r[1] + '/' + r.slice(3).join('/');
        const value = alias >= 0 ? alias : share ? seen.get(key) : undefined;
        if (value !== undefined) values[r[2]] = value;
        else {
            const id = reference(rows.length, r[3] & 15);
            seen.set(key, id);
            values[r[2]] = id;
            rows.push(r);
        }
    }
    fuseFractalOffsets(rows);
    return allocate(rows, limit);
}

function allocate(rows: number[][], limit: number) {
    const last = new Array<number>(rows.length).fill(-1);
    for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i];
        if (last[i] < 0 && r[0] !== Op.Store) continue;
        for (let j = 4; j < stride; j++) if (reg(r[j]) && last[r[j] >> 8] < 0) last[r[j] >> 8] = i;
    }
    const result: number[] = [], assigned: number[] = [], busy = new Array<boolean>(limit).fill(false);
    for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        if (last[i] < 0 && r[0] !== Op.Store) continue;
        for (let j = 4; j < stride; j++) if (reg(r[j])) {
            const n = r[j] >> 8, slot = assigned[n];
            if (last[n] === i) busy[slot] = false;
            r[j] = reference(slot, r[j] & 7);
        }
        if (r[0] !== Op.Store) {
            const dest = busy.indexOf(false);
            if (dest < 0) return;
            assigned[i] = dest;
            busy[dest] = true;
            r[2] = dest;
        }
        for (let j = 0; j < stride; j++) result.push(r[j]);
    }
    return result;
}

export const alphaTerminal = graphTerminals.indexOf('opacity'), shadowTerminal = graphTerminals.indexOf('shadowOpacity');
