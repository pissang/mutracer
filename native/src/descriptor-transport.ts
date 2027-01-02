// Word-span descriptor transport shared by the native viewer and CLI.
export interface WordSpan { at: number; data: Uint32Array; }

const bytes = (words: Uint32Array) => new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
const words = (data: Uint8Array) => new Uint32Array(data.buffer, data.byteOffset, data.byteLength / 4);

export function changedWordSpans(previous: Uint32Array, next: Uint32Array, offset = 0): WordSpan[] {
    const spans: WordSpan[] = [];
    for (let at = 0; at < next.length;) {
        if (previous[at] === next[at]) {at++; continue;}
        const start = at++;
        while (at < next.length && previous[at] !== next[at]) at++;
        spans.push({at: offset + start, data: next.subarray(start, at)});
    }
    return spans;
}

export function fullPacketParts(length: number, chunks: Uint32Array[]): Uint8Array[] {
    return [bytes(new Uint32Array([1,1,length,1])), bytes(new Uint32Array([0,length])), ...chunks.filter(chunk => chunk.length).map(bytes)];
}

export function deltaPacketParts(length: number, spans: WordSpan[]): Uint8Array[] {
    return [bytes(new Uint32Array([1,0,length,spans.length])),
        ...spans.flatMap(span => [bytes(new Uint32Array([span.at,span.data.length])),bytes(span.data)])];
}

/** Frame an update and retain the camera record for transports with a camera override. */
export function descriptorUpdate(length: number, spans: WordSpan[] | undefined, fullParts: () => Uint8Array[], camera?: WordSpan) {
    const parts = spans ? deltaPacketParts(length, spans) : fullParts();
    const isCameraSpan = ({at, data}: WordSpan) => !!camera && at >= camera.at && at + data.length <= camera.at + camera.data.length;
    const cameraOnly = !!camera && !!spans && spans.every(isCameraSpan);
    return {
        parts, full: !spans, camera: camera?.data, cameraOnly,
        withCamera: () => spans && camera ? deltaPacketParts(length, [
            ...spans.filter(span => !isCameraSpan(span)), camera
        ].sort((a, b) => a.at - b.at)) : parts,
    };
}

/** A raw descriptor client has no change detector, so compare its complete snapshots. */
export function rawDescriptorUpdate(previous: Uint32Array | undefined, next: Uint32Array, cameraRange?: [number, number]) {
    const camera = cameraRange && {at: cameraRange[0], data: next.subarray(...cameraRange)};
    let spans: WordSpan[] | undefined;
    if (previous?.length === next.length) {
        spans = cameraRange ? [
            ...changedWordSpans(previous.subarray(0, cameraRange[0]), next.subarray(0, cameraRange[0])),
            ...changedWordSpans(previous.subarray(...cameraRange), next.subarray(...cameraRange), cameraRange[0]),
            ...changedWordSpans(previous.subarray(cameraRange[1]), next.subarray(cameraRange[1]), cameraRange[1]),
        ] : changedWordSpans(previous, next);
    }
    const fullParts = () => fullPacketParts(next.length, [next]);
    return {...descriptorUpdate(next.length, spans, fullParts, camera), fullParts};
}

export function joinDescriptorParts(parts: readonly Uint8Array[]): Uint8Array {
    const packet = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
    let offset = 0;
    for (const part of parts) {packet.set(part, offset); offset += part.byteLength;}
    return packet;
}

/**
 * Materializes the shared encoder's packets for consumers that require a
 * complete descriptor (capture identity and reconnect). A delta modifies the
 * retained allocation in place; callers must finish using its previous view
 * before applying the next publication.
 */
export class DescriptorReplica {
    private current?: Uint32Array;
    private tree?: DescriptorFingerprint;

    private readonly sha256?: Sha256;
    private readonly observeCompare?: (bytes: number) => void;
    constructor(sha256?: Sha256, observeCompare?: (bytes: number) => void) {
        this.sha256 = sha256;
        this.observeCompare = observeCompare;
    }

    // Authored arrays can change in place. Only the committed replica has the
    // old bits. Coalesce dense edits so strided vertex changes cannot generate
    // a packet header and two typed-array views for every vertex.
    changedPayload(at: number, data: Uint32Array): WordSpan[] {
        const prior = this.current;
        if (!prior || at + data.length > prior.length) throw Error('Missing descriptor payload base');
        this.observeCompare?.(data.byteLength);
        const spans: WordSpan[] = [];
        let start = -1, end = 0;
        for (let i = 0; i < data.length; i++) {
            if (prior[at + i] === data[i]) continue;
            if (start >= 0 && i - end >= payloadGapWords) {
                spans.push({at: at + start, data: data.subarray(start, end)});
                start = -1;
            }
            if (start < 0) start = i;
            end = i + 1;
        }
        if (start >= 0) spans.push({at: at + start, data: data.subarray(start, end)});
        return spans;
    }

    reset() {this.current = undefined; this.tree = undefined;}

    /** Hash on first use, then revisit only blocks touched by applied spans. */
    fingerprint(): string {
        if (!this.current || !this.sha256) throw Error('Missing descriptor or SHA-256 implementation');
        this.tree ??= new DescriptorFingerprint(this.sha256);
        return this.tree.read(bytes(this.current));
    }

    apply(parts: readonly Uint8Array[]): Uint32Array {
        const [version,full,length,count] = words(parts[0]);
        if (version !== 1 || full > 1 || full && count !== 1) throw Error('Invalid descriptor packet');
        const next = full ? new Uint32Array(length) : this.current;
        if (!next || next.length !== length) throw Error('Descriptor packet needs its committed base');
        let index = 1, previousEnd = 0;
        for (let i=0; i<count; i++) {
            const [offset,size] = words(parts[index++]);
            if (!size || offset < previousEnd || offset + size > length || full && (offset !== 0 || size !== length)) throw Error('Invalid descriptor span');
            if (!full) this.tree?.invalidate(offset * Uint32Array.BYTES_PER_ELEMENT, size * Uint32Array.BYTES_PER_ELEMENT);
            let at = offset;
            while (at < offset + size) {
                const data = words(parts[index++]);
                if (!data.length || at + data.length > offset+size) throw Error('Invalid descriptor span payload');
                next.set(data,at);
                at += data.length;
            }
            previousEnd = at;
        }
        if (index !== parts.length || full && previousEnd !== length) throw Error('Incomplete descriptor packet');
        if (full) this.tree = undefined;
        this.current = next;
        return next;
    }
}

// Fixed boundaries give identical roots for full packets, deltas and skipped
// poses. Include the length so the tree shape is part of the identity.
const payloadGapWords = 16;
const blockBytes = 64 * 1024;
const digestBytes = 32;
const fanout = 64;

type Sha256 = (bytes: Uint8Array) => Uint8Array;

class DescriptorFingerprint {
    private readonly levels: Uint8Array[] = [];
    private readonly dirty = new Set<number>();

    private readonly sha256: Sha256;
    constructor(sha256: Sha256) {this.sha256 = sha256;}

    invalidate(offset: number, length: number) {
        const end = offset + length;
        for (let i = Math.floor(offset / blockBytes); i * blockBytes < end; i++) this.dirty.add(i);
    }

    // Complete all reads before the next publication mutates the descriptor.
    read(descriptor: Uint8Array): string {
        let input = descriptor, width = blockBytes, changed = this.dirty;
        for (let depth = 0; ; depth++) {
            const count = Math.ceil(input.length / width);
            const previous = this.levels[depth];
            const output = previous ?? new Uint8Array(count * digestBytes);
            const parents = new Set<number>();
            const write = (i: number) => {
                const digest = this.sha256(input.subarray(i * width, (i + 1) * width));
                if (digest.length !== digestBytes) throw Error('Invalid SHA-256 digest');
                output.set(digest, i * digestBytes);
                parents.add(Math.floor(i / fanout));
            };
            if (previous) {
                for (const i of changed) write(i);
            } else {
                for (let i = 0; i < count; i++) write(i);
                this.levels.push(output);
            }
            if (count === 1) {
                this.dirty.clear();
                const root = Array.from(output, value => value.toString(16).padStart(2, '0')).join('');
                return `tree1-${descriptor.length}-${root}`;
            }
            input = output;
            width = fanout * digestBytes;
            changed = parents;
        }
    }
}
