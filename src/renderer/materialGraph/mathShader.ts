// MaterialX 1.39.4 math and OSL-derived HSV helpers. See THIRD_PARTY_NOTICES.md
// and LICENSES/MaterialX-*.txt.
import {noiseShader, type NoiseShaderFilter, type PerlinMode} from './noiseShader.js';

interface MathHelpers {
    rotate2d: boolean;
    place2d: boolean;
    normalmap: boolean;
    hsv: boolean;
    rotate3d: boolean;
    noise: boolean | NoiseShaderFilter;
}

export function graphMathHelpers(helpers: MathHelpers, vectorCells: boolean, perlin: PerlinMode) {
    const {rotate2d, place2d, normalmap, hsv, rotate3d, noise} = helpers;
    let code = '';
    if (rotate2d) {
        code += `fn mx_rotate(p: vec2f, degrees: f32) -> vec2f { let a=degrees*0.017453292519943295; return vec2f(cos(a)*p.x-sin(a)*p.y,sin(a)*p.x+cos(a)*p.y); }\n`;
    }
    if (place2d) {
        code += `fn mx_place2d(uv:vec2f,pivot:vec2f,scale:vec2f,angle:f32,offset:vec2f,order:f32) -> vec2f {
  if(order<0.5) { return mx_rotate((uv-pivot)/scale,angle)-offset+pivot; }
  return mx_rotate(uv-pivot-offset,angle)/scale+pivot;
}\n`;
    }
    if (normalmap) {
        code += `fn mx_normalmap(value:vec3f,scale:vec2f,n:vec3f,t:vec3f,b:vec3f) -> vec3f {
  var d=value*2.0-1.0; if(dot(value,value)==0.0){d=vec3f(0.0,0.0,1.0);}
  return normalize(t*d.x*scale.x+b*d.y*scale.y+n*d.z);
}\n`;
    }
    if (hsv) {
        code += `fn mx_hsvtorgb(value:vec3f) -> vec3f {
  if(value.y<0.0001){return vec3f(value.z);}
  let h=fract(value.x)*6.0;
  let wave=abs((vec3f(h)+vec3f(0.0,4.0,2.0))-6.0*floor((vec3f(h)+vec3f(0.0,4.0,2.0))/6.0)-3.0)-1.0;
  return value.z*mix(vec3f(1.0),clamp(wave,vec3f(0.0),vec3f(1.0)),vec3f(value.y));
}
fn mx_rgbtohsv(value:vec3f) -> vec3f {
  let high=max(value.x,max(value.y,value.z));let low=min(value.x,min(value.y,value.z));let delta=high-low;
  var saturation=0.0;if(high>0.0){saturation=delta/high;}if(saturation<=0.0){return vec3f(0.0,saturation,high);}
  var hue=(value.y-value.z)/delta;
  if(value.x<high){if(value.y>=high){hue=2.0+(value.z-value.x)/delta;}else{hue=4.0+(value.x-value.y)/delta;}}
  hue/=6.0;if(hue<0.0){hue+=1.0;}return vec3f(hue,saturation,high);
}\n`;
    }
    if (noise) code += noiseShader(vectorCells, perlin, noise === true ? undefined : noise);
    if (rotate3d) {
        code += `fn mx_rotate3d(p:vec3f,degrees:f32,axis:vec3f) -> vec3f {
  let n=normalize(axis);let a=degrees*0.017453292519943295;let c=cos(a);let s=sin(a);
  return p*c-cross(n,p)*s+n*dot(n,p)*(1.0-c);
}\n`;
    }
    return code;
}
