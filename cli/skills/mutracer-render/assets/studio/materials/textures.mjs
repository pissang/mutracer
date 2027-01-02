// Repeating UV tiles. Color stops are sRGB, the last two numbers control
// base roughness and relief. Leaves use a single clamped tile.
const recipes = {
  bark:         [0x251913,0x795139,0xc6a17b,.84,2.1],
  birch:        [0x251d18,0xc4b291,0xf8f3e9,.75,1],
  leaf:         [0x0e2013,0x48742a,0xb1be58,.39,.43],
  'autumn-leaf':[0x39160e,0xd0570c,0xffcc33,.44,.45],
  moss:         [0x142413,0x50651c,0xc4c954,.97,1.45],
  grass:        [0x213211,0x68822a,0xbfbd61,.9,.9],
  soil:         [0x251a16,0x57351e,0xba9163,.91,1.6],
  mud:          [0x201913,0x503522,0x977050,.33,1.15],
  gravel:       [0x292426,0x857e6e,0xe0d3b8,.85,2],
  granite:      [0x14171a,0x918981,0xede6df,.54,.42],
  sandstone:    [0x773520,0xc07b48,0xefca93,.86,1.05],
  slate:        [0x17222b,0x47535e,0x839298,.66,.93],
  sand:         [0x997042,0xd7b482,0xffedcd,.88,.83],
  snow:         [0xb8cee6,0xe9f2fa,0xffffff,.8,.74],
  ice:          [0x92c6d6,0xc4e7ef,0xffffff,.19,.52],
  ripples:      [0xb3dade,0xe2f8fa,0xffffff,.075,1.5],
  'dry-clay':   [0x3c2117,0xa16139,0xdba865,.96,1.42],
  basalt:       [0x101014,0x333137,0x696465,.74,1.15],
  oak:          [0x643c20,0xbc8950,0xf2cc92,.6,.43],
  walnut:       [0x29140d,0x633516,0xb27847,.36,.37],
  linen:        [0x847457,0xc2b496,0xefe6d0,.95,.73],
  kraft:        [0x785129,0xba8952,0xdcb77e,.87,.36],
  paper:        [0xc2baa9,0xece5d5,0xfffdf6,.92,.21],
  plaster:      [0xa19483,0xd3cab9,0xede8dc,.96,.86],
};

export const tiles = {
  forest:['bark','birch','leaf','autumn-leaf','moss','grass'],
  terrain:['soil','mud','gravel','granite','sandstone','slate'],
  elements:['sand','snow','ice','ripples','dry-clay','basalt'],
  everyday:['oak','walnut','linen','kraft','paper','plaster'],
};

const clamp = t => Math.max(0,Math.min(1,t));
const mix = (a,b,t) => a+(b-a)*t;
const smooth = t => t*t*(3-2*t);
const wrap = (i,n) => (i%n+n)%n;
const tau = 2*Math.PI;

function fields(seed) {
  // Wrap lattice addresses before hashing so both values and slopes meet.
  function hash(i,j,nx,ny,channel=0) {
    let h = Math.imul(wrap(i,nx),374761393) ^ Math.imul(wrap(j,ny),668265263)
      ^ Math.imul(seed,1597334677) ^ Math.imul(channel,2246822519);
    h = Math.imul(h ^ (h>>>13),1274126177);
    return ((h ^ (h>>>16))>>>0)/4294967296;
  }
  function noise(u,v,nx,ny=nx) {
    const x=u*nx, y=v*ny, i=Math.floor(x), j=Math.floor(y);
    const t=smooth(x-i);
    return mix(mix(hash(i,j,nx,ny),hash(i+1,j,nx,ny),t),
      mix(hash(i,j+1,nx,ny),hash(i+1,j+1,nx,ny),t),smooth(y-j));
  }
  function cell(u,v,nx,ny=nx) {
    const x=u*nx, y=v*ny, i=Math.floor(x), j=Math.floor(y);
    let first=Infinity, second=Infinity, tint=0;
    for(let a=i-1;a<=i+1;a++) for(let b=j-1;b<=j+1;b++) {
      const dx=x-a-.15-.7*hash(a,b,nx,ny,1), dy=y-b-.15-.7*hash(a,b,nx,ny,2);
      const d=dx*dx+dy*dy;
      if(d<first) {
        second=first;
        first=d;
        tint=hash(a,b,nx,ny,3);
      } else if(d<second) second=d;
    }
    return {edge:Math.sqrt(second)-Math.sqrt(first),tint};
  }
  // Distance to tapered strokes in neighboring cells, with wrapped roots.
  function grass(u,v) {
    const n=54, x=u*n, y=v*n;
    let blade=0;
    for(let i=Math.floor(x)-1;i<=Math.floor(x)+1;i++) {
      for(let j=Math.floor(y)-1;j<=Math.floor(y)+1;j++) {
        const a=tau*hash(i,j,n,n,4);
        const dx=x-i-.5, dy=y-j-.5;
        const along=dx*Math.cos(a)+dy*Math.sin(a);
        const across=dy*Math.cos(a)-dx*Math.sin(a);
        const t=.5+along/(1+hash(i,j,n,n,5)*.85);
        if(t>0 && t<1) blade=Math.max(blade,clamp(1-Math.abs(across)/(t*.22+.055))*t);
      }
    }
    return blade;
  }
  return {noise,cell,grass};
}

// Return a palette coordinate and a height. Small-scale noise is shared
// between channels to keep pore color, rough and normal detail registered.
function sample({noise:n,cell,grass},id,u,v) {
  const cloud=.52*n(u,v,4)+.29*n(u,v,9)+.19*n(u,v,23);
  const grit=n(u,v,137)-.5, grain=n(u,v,57)-.5;
  const x=u+.12*(cloud-.5)+.009*grain, y=v+.07*(n(u,v,6)-.5)+.004*grain;
  switch (id) {
    case 'bark': {
      const ridge=clamp(cell(x,v,17,4).edge*5);
      const h=.52*ridge+.32*n(x,v,75,8)+.15*grain;
      return [h-.17+.21*grit,h+.05*grit];
    }
    case 'birch': {
      const scar=clamp((n(u,y,6,76)+.35*grain-.68)*5);
      return [.5+.58*cloud-.78*scar+.1*grit,.26*cloud-.32*scar+.1*grit];
    }
    case 'leaf': case 'autumn-leaf': {
      // Taper the midrib and stagger side veins across it. A fine network
      // joins them. Dry tissue darkens and reflects a broader highlight.
      const d=Math.abs(u-.5), autumn=id==='autumn-leaf';
      const phase=v*10-2.8*d-4.7*d*d+(u>.5 ? .35 : 0)+.75*cloud+.07*grain;
      const dist=Math.abs(phase-Math.round(phase));
      const rib=clamp(1-d/(.003+.016*(1-v)));
      const vein=clamp(1-dist/(.061-.098*d))*(1-1.65*d);
      const web=clamp(1-15*cell(x,y,32,65).edge);
      const fleck=n(u,v,48,95)*.6+n(u,v,97,194)*.4;
      const damage=clamp(6*(fleck+.35*grain+.45*d+.28*n(u,v,11,21)-1.09));
      const edge=clamp((d+.064*grain+.046*grit-.445)*20);
      const dry=clamp(damage+edge*.85+.32*clamp((.42-cloud)*6));
      const tone=.52+(cloud-.48)*(autumn ? 1.13 : .73)+.26*grain+.2*grit
        +.49*rib+.34*vein+.09*web-.66*dry-.18*d;
      const h=.36*rib+.18*vein+.047*web+.025*grit+.042*grain
        +.11*Math.cos(tau*phase)-.042*damage;
      return [tone,h,.48*dry+.13*grain+.12*grit-.075*rib];
    }
    case 'moss': {
      const h=.52*cloud+.31*n(x,y,32)+.36*grit+.2*grain;
      return [1.42*h-.22,h];
    }
    case 'grass': {
      const blades=grass(u,v);
      return [.57*cloud+.86*blades+.25*grain+.22*grit,.45*blades+.16*grit];
    }
    case 'soil': case 'mud': {
      const wet=id==='mud';
      const h=cloud+.32*grain+.35*grit;
      return [h-.11,wet ? Math.max(.44,h*.8) : h*.63];
    }
    case 'gravel': case 'dry-clay': case 'ice': {
      const stone=id==='gravel', ice=id==='ice';
      const {edge,tint}=cell(x,y,stone ? 24 : 7);
      const border=1-clamp(edge*(ice ? 38 : stone ? 6 : 16));
      if (ice) return [.12+.55*cloud+.78*border,.21*border+.4*cloud];
      return [.15+.42*cloud+(stone ? .61 : .26)*tint-.48*border+.18*grit,
        .44*(1-border)+.17*tint+.1*grit];
    }
    case 'granite': {
      const crystal=cell(x,y,72).tint;
      return [.23*cloud+.85*crystal+.36*grit,.31*crystal+.24*grit];
    }
    case 'sandstone': case 'slate': {
      const stratum=Math.sin(tau*(v*9+1.8*cloud+.14*n(u,v,14)));
      const layers=n(u,y,3,68);
      const h=.27*stratum+.33*layers+.18*grain;
      return [.31+.56*cloud+h*.61+.21*grit,h*.53+.1*grit];
    }
    case 'sand': case 'ripples': {
      const water=id==='ripples';
      const wave=Math.sin(tau*(v*8+cloud*1.6+.13*n(u,v,7)));
      const ripple=.5+.18*wave+.3*(n(u,v,5,29)-.5);
      return water ? [.52+.4*cloud,ripple+.18*n(u,v,11,43)]
        : [.14+.33*cloud+.49*ripple+.34*grit,ripple+.15*grit];
    }
    case 'basalt': {
      const pore=clamp((n(u,v,71)-.68)*5);
      return [cloud-.45*pore+.3*grit,.34*cloud-.25*pore+.21*grit];
    }
    case 'snow': return [.24+.78*cloud+.31*grit,.78*cloud+.14*grit+.14*grain];
    case 'oak': case 'walnut': {
      const wood=u+.08*n(u,v,6,2)+.017*n(u,v,19,4);
      const ring=Math.pow(.5+.5*Math.cos(tau*wood*22),5);
      const h=.4*cloud+.54*n(wood,v,113,5)-.27*ring;
      return [.07+h+.12*grit,h*.46+.08*grit];
    }
    case 'linen': {
      const a=Math.cos(tau*48*u), b=Math.cos(tau*48*v);
      const h=.52+.19*(a+b)+.14*Math.cos(tau*24*(u+v));
      return [h+.15*grit,h*.45+.06*grit];
    }
    case 'paper': case 'kraft': case 'plaster': {
      const h=.58*cloud+.28*grain+.33*grit;
      return [.27+h,h*.6];
    }
    default: throw Error('Unknown texture '+id);
  }
}

export function textured(T,id,{size=256,seed=1,repeat=[1,1],strength=1}={}) {
  if (!Object.hasOwn(recipes,id)) throw Error('Unknown texture '+id);
  if (!Number.isInteger(size) || size<32 || size>2048 || !Number.isSafeInteger(seed) ||
      !Number.isFinite(strength) || strength<0 || !Array.isArray(repeat) || repeat.length!==2 ||
      !repeat.every(t=>Number.isFinite(t) && t>0)) throw Error('Invalid texture settings');
  const leaf=id==='leaf'||id==='autumn-leaf';
  if (leaf && repeat.some(t=>t!==1)) throw Error('Use one UV tile per leaf');
  const [dark,mid,light,roughness,relief]=recipes[id];
  const field=fields(seed), count=size*size;
  const albedo=new Uint8Array(4*count), normal=new Uint8Array(4*count), rough=new Uint8Array(4*count);
  const heights=new Float32Array(count);
  for(let i=0;i<count;i++) {
    const [tone,h,roughDelta]=sample(field,id,(i%size+.5)/size,(Math.floor(i/size)+.5)/size);
    heights[i]=h;
    const a=tone<.5 ? dark : mid, b=tone<.5 ? mid : light;
    for(let ch=0;ch<3;ch++) {
      const shift=16-8*ch;
      albedo[4*i+ch]=mix((a>>>shift)&255,(b>>>shift)&255,clamp(2*tone-(tone<.5 ? 0 : 1)));
    }
    albedo[4*i+3]=255;
    rough.fill(Math.round(255*clamp(roughness+(roughDelta ?? roughness*(.32*h-.16)))),4*i,4*i+3);
    rough[4*i+3]=255;
  }
  const index=i=>leaf ? Math.min(size-1,Math.max(0,i)) : wrap(i,size);
  const at=(x,y)=>heights[index(y)*size+index(x)];
  const scale=relief*size/256;
  for(let y=0;y<size;y++) for(let x=0;x<size;x++) {
    const dx=(at(x-1,y)-at(x+1,y))*scale, dy=(at(x,y-1)-at(x,y+1))*scale;
    const r=127.5/Math.hypot(dx,dy,1);
    normal.set([128+dx*r,128+dy*r,128+r,255],4*(y*size+x));
  }
  function map(data,colorSpace) {
    const t=new T.DataTexture(data,size,size);
    if (!leaf) t.wrapS=t.wrapT=T.RepeatWrapping;
    t.repeat.set(...repeat);
    t.colorSpace=colorSpace;
    t.magFilter=T.LinearFilter;
    t.minFilter=T.LinearMipmapLinearFilter;
    t.generateMipmaps=true;
    t.needsUpdate=true;
    return t;
  }
  const m=new T.MeshPhysicalMaterial({name:id,map:map(albedo,T.SRGBColorSpace),
    normalMap:map(normal,T.NoColorSpace),normalScale:new T.Vector2(strength,strength),
    roughnessMap:map(rough,T.NoColorSpace)});
  if (leaf) {
    m.side=T.DoubleSide;
    m.transmission=.16;
    m.userData.mutracerOpenPBR={thinWalled:true};
  }
  if (id==='ice'||id==='ripples') {
    m.transmission=id==='ice' ? .75 : .97;
    m.ior=id==='ice' ? 1.31 : 1.333;
    m.attenuationColor.set(id==='ice' ? 0x9fd7ee : 0x74c6c8);
    m.attenuationDistance=1;
  }
  return m;
}
