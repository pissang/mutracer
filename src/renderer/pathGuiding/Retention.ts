import {GUIDE_SAMPLE_SPILL, guidePoolCapacity, guidePoolQuotas} from './layout.js';
import {
  GUIDE_RETENTION_BUCKETS, GUIDE_RETENTION_STATE_BYTES, guideRetentionSource
} from './retention.wgsl.js';

const INDIRECT_BYTES = 16;
const shifts = [24, 16, 8, 0] as const;

export class GuideRetention {
  readonly ready: Promise<void>;
  private readonly workspace: GPUBuffer;
  private readonly histogram: GPUBuffer;
  private readonly dispatch: GPUBuffer;
  private readonly layout: GPUBindGroupLayout;
  private readonly dispatchGroup: GPUBindGroup;
  private readonly pipelines = new Map<string, GPUComputePipeline>();

  constructor(private readonly device: GPUDevice, capacity: number, volume: boolean) {
    const storage = (binding: number): GPUBindGroupLayoutEntry => ({
      binding, visibility: GPUShaderStage.COMPUTE, buffer: {type: 'storage'}
    });
    this.layout = device.createBindGroupLayout({entries: [storage(0), storage(1), storage(2)]});
    const indirect = device.createBindGroupLayout({entries: [storage(0)]});
    const ordinaryLayout = device.createPipelineLayout({bindGroupLayouts: [this.layout]});
    const directLayout = device.createPipelineLayout({bindGroupLayouts: [this.layout, indirect]});
    const records = guidePoolCapacity(capacity, volume) + GUIDE_SAMPLE_SPILL;
    // Each hole needs one discarded entry in the prefix and one retained
    // entry in the suffix. Both groups together occupy at most this buffer.
    this.workspace = device.createBuffer({
      label: 'OpenPGL retention workspace', size: GUIDE_RETENTION_STATE_BYTES + Math.floor(records / 2) * 4,
      usage: GPUBufferUsage.STORAGE
    });
    this.histogram = device.createBuffer({
      label: 'OpenPGL retention histogram', size: 4 * GUIDE_RETENTION_BUCKETS * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    this.dispatch = device.createBuffer({
      label: 'OpenPGL retention dispatch', size: 3 * INDIRECT_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT
    });
    this.dispatchGroup = device.createBindGroup({
      layout: indirect, entries: [{binding: 0, resource: {buffer: this.dispatch}}]
    });
    const module = device.createShaderModule({
      label: 'OpenPGL sample retention', code: guideRetentionSource(guidePoolQuotas(capacity, volume))
    });
    const pipeline = async (entryPoint: string, label = entryPoint, direct = false, constants?: Record<string, number>) => {
      this.pipelines.set(label, await device.createComputePipelineAsync({
        label: 'OpenPGL retention ' + label, layout: direct ? directLayout : ordinaryLayout,
        compute: {module, entryPoint, constants}
      }));
    };
    this.ready = Promise.all([
      pipeline('begin', 'begin', true), pipeline('begin', 'final', true, {FINAL: 1}),
      pipeline('publish', 'publish', true), pipeline('selectBucket'), pipeline('clearHistogram'), pipeline('findHoles'),
      pipeline('compact'), ...shifts.map(shift => pipeline('bin', 'bin' + shift, false, {SHIFT: shift}))
    ]).then(() => {});
  }

  get bytes() { return this.workspace.size + this.histogram.size + this.dispatch.size; }

  bind(samples: GPUBufferBinding) {
    return this.device.createBindGroup({layout: this.layout, entries: [
      {binding: 0, resource: samples},
      {binding: 1, resource: {buffer: this.workspace}},
      {binding: 2, resource: {buffer: this.histogram}}
    ]});
  }

  encode(encoder: GPUCommandEncoder, group: GPUBindGroup, final = false) {
    const pass = encoder.beginComputePass({label: 'OpenPGL retention'});
    this.encodeInPass(pass, group, final);
    pass.end();
  }

  encodeInPass(pass: GPUComputePassEncoder, group: GPUBindGroup, final = false) {
    const direct = (entry: string) => {
      pass.setPipeline(this.pipelines.get(entry)!);
      if (entry !== 'clearHistogram') pass.setBindGroup(1, this.dispatchGroup);
      pass.dispatchWorkgroups(1);
    };
    const indirect = (entry: string, offset = 0) => {
      pass.setPipeline(this.pipelines.get(entry)!);
      pass.dispatchWorkgroupsIndirect(this.dispatch, offset);
    };
    pass.setBindGroup(0, group);
    direct(final ? 'final' : 'begin');
    for (const shift of shifts) {
      direct('clearHistogram');
      indirect('bin' + shift);
      indirect('selectBucket', 2 * INDIRECT_BYTES);
    }
    direct('publish');
    indirect('findHoles');
    indirect('compact', INDIRECT_BYTES);
  }

  dispose() {
    this.workspace.destroy();
    this.histogram.destroy();
    this.dispatch.destroy();
  }
}
