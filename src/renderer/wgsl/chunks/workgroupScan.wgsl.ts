/** Inclusive scan of 256 unsigned counts, shared by the photon and guide bins. */
export const workgroupScan = /* wgsl */ `
  var<workgroup> scan:array<u32,256>;
  fn inclusiveScan(local:u32,value:u32)->u32 {
    scan[local]=value;
    workgroupBarrier();
    for(var stride=1u;stride<256u;stride*=2u) {
      var previous=0u;
      if(local>=stride) {
        previous=scan[local-stride];
      }
      workgroupBarrier();
      scan[local]+=previous;
      workgroupBarrier();
    }
    return scan[local];
  }
`;
