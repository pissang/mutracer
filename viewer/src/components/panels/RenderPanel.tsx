import { AGX_RANGES, agxLookOptions, toneMappingOptions } from '../../toneMapping';
import { useState } from 'react';
import { Aperture, Monitor, Palette, RotateCcw, Sparkles, Sun } from 'lucide-react';
import { MAX_PATH_EVENTS_WEBGL, MAX_PATH_EVENTS_WGPU } from '../../../../src/renderer/pathLimits';
import type { OIDNModel } from '@meimu/mutracer';
import { DEFAULT_SETTINGS, setSettings, useViewer, type Settings } from '../../store';
import { ResolutionSelect } from '../ResolutionSelect';
import { Field, Hint, Scrub, Section, Segmented, Select, Switch } from '../ui/controls';


const agxControls = [
  { key: 'agxContrast', label: 'AgX contrast', title: 'Increase contrast around 18% gray in log space' },
  { key: 'agxSaturation', label: 'AgX saturation', title: 'Adjust color intensity in log space' },
  { key: 'agxSlope', label: 'AgX slope', title: 'Raise to brighten the log signal before power' },
  { key: 'agxPower', label: 'AgX power', title: 'Raise to darken midtones' }
] as const;

export function RenderPanel() {
  const s = useViewer((state) => state.settings);
  const backend = useViewer((state) => state.backend.name);
  const native=useViewer(state=>state.nativeCapabilities);
  const rr=useViewer(state=>state.nativeRayReconstruction);
  const imageWidth = useViewer(state => state.stats.width);
  const imageHeight = useViewer(state => state.stats.height);
  const pixelHeight = Math.max(1, s.resolutionHeight ?? imageHeight);
  const pixelWidth = Math.max(1, Math.round(pixelHeight * (s.outputAspect ?? imageWidth / Math.max(1, imageHeight))));
  const bvhBusy = useViewer((state) => state.stats.phase === 'preparing' || state.loading !== null || state.export !== null);
  const webgl = backend === 'WebGL 2';
  const webgpu = backend === 'WebGPU';
  const jnlm = webgl || s.denoiseModel === 'jnlm';
  const [open, setOpen] = useState({ effects: false, jnlm: false });
  const update = (patch: Partial<Settings>) => setSettings(patch);

  return (
    <>
      {native?.dlssRR&&<Section title="Native"><Switch label="DLSS Ray Reconstruction" checked={!!rr} onChange={value=>useViewer.setState({nativeRayReconstruction:value})}><span className="field-label">DLSS Ray Reconstruction</span></Switch></Section>}
      <Section title="Quality" icon={<Aperture size={14} />}>
        <Scrub label="Max samples" value={s.maxSamples} min={4} max={16384} log onChange={(v) => update({ maxSamples: v })} />
        <Scrub label="Bounces" value={s.bounces} min={1} max={webgl ? MAX_PATH_EVENTS_WEBGL : MAX_PATH_EVENTS_WGPU} step={1} onChange={(v) => update({ bounces: v })} />
        <div className="resolution-controls">
          <ResolutionSelect prefix="Res" />
        </div>
        {native && <>
          <Scrub label="Width" unit="px" value={pixelWidth} min={1} max={native.maxImageDimension} step={1}
            onChange={width => update({resolutionHeight: pixelHeight, outputAspect: width / pixelHeight})} />
          <Scrub label="Height" unit="px" value={pixelHeight} min={1} max={native.maxImageDimension} step={1}
            onChange={height => update({resolutionHeight: height, outputAspect: pixelWidth / height})} />
        </>}
        <Field label="Sampling">
          <Select
            label="Sampling pattern"
            value={s.samplingPattern}
            options={[
              { value: 'sobol', label: 'Sobol', hint: 'Default' },
              { value: 'zsobol', label: 'Z-Sobol', hint: 'Low spp, no denoiser' },
              { value: 'random', label: 'Random' }
            ]}
            onChange={(v) => update({ samplingPattern: v })}
          />
        </Field>
        {!native&&<Field label="BVH builder">
          <Segmented
            label="BVH builder"
            value={s.bvhBuilder}
            options={[{ value: 'tinybvh', label: 'tinybvh' }, { value: 'builtin', label: 'builtin' }]}
            disabled={bvhBusy}
            onChange={(v) => update({ bvhBuilder: v })}
          />
        </Field>}
        <Scrub label="Clamping" value={s.clamping} min={0} max={100} step={1} format={(v) => (v === 0 ? 'Off' : String(v))} onChange={(v) => update({ clamping: v })} />
      </Section>

      <Section title="Viewport" icon={<Monitor size={14} />}>
        <Switch label="Interactive preview" checked={s.previewEnabled} onChange={(v) => update({ previewEnabled: v })}>
          <span className="field-label">Interactive preview</span>
        </Switch>
        {s.previewEnabled && <>
          <Scrub label="Max preview scale" title="Preview scale relative to the full viewport, independent of final resolution" value={s.previewMaxResolutionScale} min={0.25} max={1} onChange={(v) => update({ previewMaxResolutionScale: v })} />
          {(webgpu || native) && <Switch label="Temporal preview" checked={s.temporalPreview} onChange={(v) => update({ temporalPreview: v })}>
            <span className="field-label">Temporal preview</span>
          </Switch>}
          {webgpu && !native && s.temporalPreview && <Select
            label="Preview denoiser"
            prefix="Denoiser"
            value={s.temporalDenoiser}
            disabled={!s.denoise || !s.denoiseWhileConverging}
            options={[
              { value: 'oidn', label: 'OIDN small' },
              { value: 'atrous', label: 'À-trous + TAA' }
            ]}
            onChange={(v) => update({ temporalDenoiser: v })}
          />}
        </>}
        {!webgl && <Switch label="Display upscale" checked={s.displayUpscale} onChange={(v) => update({ displayUpscale: v })}>
          <span className="field-label">Display upscale</span>
        </Switch>}
        {(native || webgpu) && <Switch label="Radiance cache" checked={s.radianceCache}
          onChange={(radianceCache) => update({radianceCache})}>
          <span className="field-label">Radiance cache</span>
        </Switch>}
      </Section>

      <Section title="Caustics" icon={<Sun size={14} />} actions={<Switch label="Caustics" checked={s.caustics} onChange={v=>update({caustics:v})}/> }>
        {s.caustics&&<>
          <Switch label="Light tracing" checked={s.causticLightTracing} disabled={webgl} onChange={v=>update({causticLightTracing:v})}><span className="field-label">Light tracing</span></Switch>
          <Switch label="Photon mapping" checked={s.causticPhotonMapping} disabled={webgl} onChange={v=>update({causticPhotonMapping:v})}><span className="field-label">Photon mapping</span></Switch>
          {webgl&&<Hint>Light tracing and photon mapping require WebGPU.</Hint>}
        </>}
      </Section>

      <Section
        title="Denoiser"
        icon={<Sparkles size={14} />}
        actions={<>
          {s.denoise && <button className="icon-btn sm" title="Reset selected denoiser parameters" aria-label={`Reset ${jnlm ? 'JNLM' : 'OIDN'} settings`} onClick={() => update(jnlm ? {
            jnlmStrength: DEFAULT_SETTINGS.jnlmStrength,
            jnlmSearchRadius: DEFAULT_SETTINGS.jnlmSearchRadius,
            jnlmPatchRadius: DEFAULT_SETTINGS.jnlmPatchRadius,
            jnlmAlbedoBandwidth: DEFAULT_SETTINGS.jnlmAlbedoBandwidth,
            jnlmNormalBandwidth: DEFAULT_SETTINGS.jnlmNormalBandwidth,
            jnlmIterations: DEFAULT_SETTINGS.jnlmIterations
          } : { denoiseModel: 'standard', oidnModel: 'standard', oidnMaxTileSize: 0 })}>
            <RotateCcw size={12} />
          </button>}
          <Switch label="Denoiser" checked={s.denoise} onChange={(v) => update({ denoise: v })} />
        </>}
      >
        {s.denoise && <>
          <Segmented
            label="Denoiser type"
            value={jnlm ? 'jnlm' : 'oidn'}
            options={[{ value: 'jnlm', label: 'JNLM' }, { value: 'oidn', label: 'OIDN', disabled: webgl }]}
            onChange={(v) => update({ denoiseModel: v === 'jnlm' ? 'jnlm' : s.oidnModel })}
          />
          {webgl && <Hint>OIDN requires WebGPU.</Hint>}
          {jnlm && <Scrub label="Strength" title="Higher values remove more lighting noise" value={s.jnlmStrength} min={0.1} max={3} step={0.1} onChange={(v) => update({ jnlmStrength: v })} />}
          {jnlm ? <Section
            title="More parameters"
            open={open.jnlm}
            onOpenChange={(v) => setOpen((o) => ({ ...o, jnlm: v }))}
          >
            <Scrub label="Search radius" title="Search a larger neighborhood for similar pixels; higher values cost more" value={s.jnlmSearchRadius} min={1} max={16} step={1} unit="px" onChange={(v) => update({ jnlmSearchRadius: v })} />
            <Scrub label="Patch radius" title="Radius of the color comparison patch; smaller patches preserve small details" value={s.jnlmPatchRadius} min={0} max={3} step={1} unit="px" onChange={(v) => update({ jnlmPatchRadius: v })} />
            <Scrub label="Albedo tolerance" title="Lower values protect texture more; higher values smooth more" value={s.jnlmAlbedoBandwidth} min={0.01} max={1} step={0.01} onChange={(v) => update({ jnlmAlbedoBandwidth: v })} />
            <Scrub label="Normal tolerance" title="Lower values protect geometric detail; higher values smooth across surface changes" value={s.jnlmNormalBandwidth} min={0.005} max={0.5} step={0.005} onChange={(v) => update({ jnlmNormalBandwidth: v })} />
            <Scrub label="Filter passes" title="More passes remove broader noise patches; may soften detail" value={s.jnlmIterations} min={1} max={4} step={1} onChange={(v) => update({ jnlmIterations: v })} />
          </Section> : <>
            <Select<OIDNModel>
              label="OIDN model"
              prefix="Model"
              value={s.oidnModel}
              options={[
                { value: 'standard', label: 'Standard', hint: 'Balanced' },
                { value: 'small', label: 'Small', hint: 'Faster' },
                { value: 'cleanAuxLarge', label: 'Large', hint: 'Prefilters albedo and normals' }
              ]}
              onChange={(v) => update({ denoiseModel: v, oidnModel: v })}
            />
            {native && <Select
              label="OIDN tile size"
              prefix="Tile size"
              value={String(s.oidnMaxTileSize)}
              options={[{ value: '0', label: 'Auto' }, ...[256, 512, 1024, 2048].map((v) => ({ value: String(v), label: `${v} px` }))]}
              onChange={(v) => update({ oidnMaxTileSize: Number(v) })}
            />}
          </>}
        </>}
      </Section>

      <Section title="Color" icon={<Palette size={14} />}>
        <Switch label="HDR output" checked={!webgl && s.hdrOutputEnabled} disabled={native?!native.hdrWindow:backend !== 'WebGPU'} onChange={(v) => update({ hdrOutputEnabled: v })}>
          <span className="field-label">HDR output</span>
        </Switch>
        <Hint>{webgl ? 'HDR output requires WebGPU.' : 'Requires an HDR display and a compatible browser; falls back to SDR when unsupported.'}</Hint>
        <Select
          label="Tone mapping"
          prefix="Tone mapping"
          value={s.toneMapping}
          disabled={!webgl && s.hdrOutputEnabled}
          options={toneMappingOptions}
          onChange={(v) => update({ toneMapping: v })}
        />
        {s.toneMapping === 'agx-blender' && (webgl || !s.hdrOutputEnabled) && <>
          <Select label="AgX look" prefix="Look" value={s.agxLook} options={agxLookOptions} onChange={agxLook => update({ agxLook })} />
          {agxControls.map(({ key, label, title }) => (
            <Scrub key={key} label={label} title={title} value={s[key]}
              min={AGX_RANGES[key][0]} max={AGX_RANGES[key][1]}
              disabled={key === 'agxSaturation' && s.agxLook === 'greyscale'}
              onChange={value => update({ [key]: value })} />
          ))}
        </>}
        <Scrub label="Exposure" value={s.exposure} min={0} max={4} onChange={(v) => update({ exposure: v })} />
        <Scrub label="Contrast" value={s.contrast} min={0.5} max={1.5} onChange={(v) => update({ contrast: v })} />
        <Scrub label="Saturation" value={s.saturation} min={0} max={2} onChange={(v) => update({ saturation: v })} />
        <div className="grid2">
          <Scrub label="Temp" title="Temperature" value={s.temperature} min={-1} max={1} onChange={(v) => update({ temperature: v })} />
          <Scrub label="Tint" value={s.tint} min={-1} max={1} onChange={(v) => update({ tint: v })} />
        </div>
      </Section>

      <Section
        title="Effects"
        icon={<Sun size={14} />}
        value={s.bloomIntensity > 0 ? 'bloom' : s.vignette > 0 ? 'vignette' : 'off'}
        open={open.effects}
        onOpenChange={(v) => setOpen((o) => ({ ...o, effects: v }))}
      >
        <Scrub label="Bloom" value={s.bloomIntensity} min={0} max={1} onChange={(v) => update({ bloomIntensity: v })} />
        {s.bloomIntensity > 0 && (
          <div className="grid2">
            <Scrub label="Threshold" value={s.bloomThreshold} min={0} max={4} onChange={(v) => update({ bloomThreshold: v })} />
            <Scrub label="Radius" value={s.bloomRadius} min={0} max={1} onChange={(v) => update({ bloomRadius: v })} />
          </div>
        )}
        <Scrub label="Vignette" value={s.vignette} min={0} max={1} onChange={(v) => update({ vignette: v })} />
      </Section>

    </>
  );
}
