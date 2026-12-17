import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Download, FileUp, ImagePlus, LoaderCircle, MousePointerClick, RotateCcw, Workflow, X } from 'lucide-react';
import type { MaterialGraphDiagnostic } from '@meimu/mutracer';
import { showToast, useViewer, type SelectedMaterial } from '../../store';
import { MATERIALX_IMPORT, getEngine } from '../../engine/ViewerEngine';
import { thumbnailUrl } from '../../engine/presets';
import {
  MATERIAL_GROUPS, MATERIAL_PRESET_CATEGORIES, MATERIAL_PRESETS, TEXTURE_SLOTS, hexToLinear, linearToHex,
  type MaterialGroup, type MaterialPresetCategory, type MaterialParam, type MaterialValues, type TextureKey
} from '../../engine/materialParams';
import { ColorField, Hint, NumberField, Scrub, Section, Segmented, Select, Switch } from '../ui/controls';
import { PolyHavenLogo } from '../PolyHavenLogo';
import { readDroppedItems, toPathedFiles } from '../../engine/droppedFiles';
import { togglePanel } from '../layout/panels';
import { isMaterialXDrop, materialDropTarget, TEXTURE_ACCEPT, textureDropError } from '../../engine/materialDrop';
import { MATERIALX_SAMPLES, materialXSampleFiles } from '../../engine/materialxSamples';
import { graphParameters, type GraphParameterSummary } from '../../engine/materialGraphSummary';
import { setParameter } from '../../engine/graphEdit';
import { LightPanel } from './LightPanel';

// Kept across material selections.
let lastPresetCategory: MaterialPresetCategory = 'basic';

export function MaterialPanel() {
  const material = useViewer((s) => s.material);
  const [presetCategory, setPresetCategory] = useState(lastPresetCategory);
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  const browsing = useViewer((s) => s.ui.textureBrowser);
  const materialBrowsing = useViewer((s) => s.ui.materialBrowser);
  const webgl = useViewer((s) => s.backend?.name === 'WebGL 2');
  const [dropping, setDropping] = useState(false);
  const graphState = useGraphDiagnostics();
  const light = useViewer((s) => s.light);

  if (!material && light) return <LightPanel />;
  if (!material) {
    return (
      <div className="empty-panel">
        <MousePointerClick size={22} />
        <strong>No material selected</strong>
        <span>Click an object in the viewport or pick a material in the scene tree.</span>
      </div>
    );
  }

  const set = (values: MaterialValues, label: string, mergeKey?: string) =>
    getEngine()?.setMaterialValues(material.id, values, label, mergeKey);
  const textures = new Set(material.textures);
  const driven = new Map(material.graph?.inputs.map(input => [input.key, input]));
  const diagnostics = graphState?.diagnostics ?? [];
  // WebGL 2 renders the material values of graphs that do not reduce to texture slots.
  const fallback = webgl && !material.graph?.webgl;
  const textureCount = Object.keys(material.maps).length + (material.graph?.images.length ?? 0);
  const base = material.values.baseColor as [number, number, number];
  const isOpen = (group: MaterialGroup) => {
    if (openGroups[group.id] !== undefined) return openGroups[group.id];
    if (group.id === 'displacement') return true;
    if (material.graph?.inputs.some(input => groupOf(input.key) === group.id)) return true;
    if (!group.weight) return group.id !== 'advanced';
    return Number(material.values[group.weight]) > 0;
  };

  return (
    <div className="material-panel" data-drop={dropping || undefined}
      onDropCapture={() => setDropping(false)}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        setDropping(true);
      }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropping(false); }}
      onDrop={async (e) => {
        e.preventDefault();
        setDropping(false);
        const target = materialDropTarget('panel', null, { materialId: material.id, objectId: null, name: material.name });
        try {
          const files = await readDroppedItems(e.dataTransfer.items);
          if (MATERIALX_IMPORT && isMaterialXDrop(files)) await getEngine()?.importMaterialX(target!.materialId, files);
          else showToast('Drop a MaterialX package here, or an image on a texture slot', 'error');
        } catch (error) { showToast(`Could not read dropped files: ${(error as Error).message}`, 'error'); }
      }}>
      <div className="mat-card">
        <i className="mat-ball" style={{ '--c': linearToHex(base) } as React.CSSProperties} />
        <div>
          <strong>{material.name}</strong>
          <small>{material.meshName || 'Mesh'}{material.users > 1 ? ` · shared by ${material.users} meshes` : ''}<MaterialGraphStatus state={graphState} /></small>
        </div>
        <div className="mat-card__actions">
          <MaterialTools materialId={material.id} />
          <button className="icon-btn sm" title="Reset to loaded values" aria-label="Reset material" onClick={() => getEngine()?.resetMaterial(material.id)}>
            <RotateCcw size={13} />
          </button>
        </div>
      </div>
      {material.graph && material.graph.inputs.length > 0 && <div className="mat-graph">
        <Workflow size={12} />
        <span>MaterialX graph · {material.graph.inputs.length} {material.graph.inputs.length === 1 ? 'input' : 'inputs'}</span>
        <button className="graph-use" title="Disconnect every graph input and edit all values here"
          onClick={() => getEngine()?.clearMaterialGraph(material.id, 'Use values for all')}>Use values for all</button>
      </div>}
      <div className="mat-presets">
        <Segmented label="Preset category" value={presetCategory}
          options={MATERIALX_IMPORT ? MATERIAL_PRESET_CATEGORIES : MATERIAL_PRESET_CATEGORIES.filter((c) => c.value !== 'materialx')}
          onChange={(v) => { lastPresetCategory = v; setPresetCategory(v); }} />
        <div className={`preset-grid${presetCategory === 'materialx' ? ' preset-grid--scroll' : ''}`} aria-label="Material presets">
          {presetCategory === 'materialx' ? MATERIALX_SAMPLES.map((sample) => (
            <button key={sample.id} className="preset" title={`Import ${sample.label} MaterialX`}
              onClick={() => getEngine()?.importMaterialX(material.id, materialXSampleFiles(sample))}>
              <img src={thumbnailUrl(`materialx-${sample.id}`)} alt="" /><span>{sample.label}</span>
            </button>
          )) : MATERIAL_PRESETS.filter((preset) => preset.category === presetCategory).map((preset) => (
            <button key={preset.id} className="preset" title={`Apply ${preset.label}`}
              onClick={() => getEngine()?.applyMaterialPreset(material.id, preset.values, `${preset.label} preset`)}>
              <img src={thumbnailUrl(`material-${preset.id}`)} alt="" /><span>{preset.label}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="tex-browse hide-m">
        <button className="btn" aria-pressed={browsing} data-on={browsing || undefined}
          title={browsing ? 'Hide Poly Haven textures' : 'Browse Poly Haven textures'}
          onClick={() => togglePanel('textures')}>
          <PolyHavenLogo />Poly Haven
        </button>
        {MATERIALX_IMPORT &&
          <button className="btn" aria-pressed={materialBrowsing} data-on={materialBrowsing || undefined}
            title={materialBrowsing ? 'Hide GPUOpen materials' : 'Browse GPUOpen MaterialX materials'}
            onClick={() => togglePanel('gpuopen')}>
            <Download size={14} />GPUOpen
          </button>
        }
      </div>
      {material.graph && <GraphParameters material={material}
        open={openGroups.graphParameters ?? true}
        onOpenChange={(open) => setOpenGroups((g) => ({ ...g, graphParameters: open }))} />}
      {MATERIAL_GROUPS.map((group) => {
        const weight = group.weight ? Number(material.values[group.weight]) : undefined;
        const extra = material.graph?.inputs.filter(input => !PARAM_LABELS.has(input.key) && groupOf(input.key) === group.id) ?? [];
        const link = (input: GraphInput, label: string) => (
          <GraphLink key={input.terminal} material={material} input={input} label={label} fallback={fallback} diagnostics={diagnostics} />
        );
        return (
          <Section
            key={group.id}
            title={group.label}
            value={group.weight && driven.has(group.weight) && !fallback
              ? <Workflow size={11} aria-label="Graph" />
              : weight !== undefined ? formatWeight(weight) : undefined}
            open={isOpen(group)}
            onOpenChange={(open) => setOpenGroups((g) => ({ ...g, [group.id]: open }))}
          >
            {group.id === 'displacement' && !!material.materialXHeights?.length &&
              <PackageHeightMaps key={material.id + material.materialXHeights.join('|')} material={material} disabled={webgl} />}
            {group.params.map((param) => driven.has(param.key) && !fallback ? link(driven.get(param.key)!, param.label) : (
              <ParamControl key={param.key} param={param.key === 'displacementScale'
                ? { ...param, ...material.displacementRange } : param.key === 'displacementBias'
                  ? { ...param, ...material.displacementRange, min: -material.displacementRange.max } : param} values={material.values} textures={textures}
                disabled={group.id === 'displacement' && webgl}
                graph={driven.get(param.key)}
                onChange={(values) => set(values, paramLabel(group, param), `${material.id}:${param.key}`)} />
            ))}
            {extra.map(input => link(input, groupLabel(input.key, group)))}
            {group.id === 'displacement' && webgl && <Hint>Displacement requires WebGPU.</Hint>}
          </Section>
        );
      })}
      <Section
        title="Textures"
        value={String(textureCount)}
        open={openGroups.textures ?? textureCount > 0}
        onOpenChange={(open) => setOpenGroups((g) => ({ ...g, textures: open }))}
      >
        {material.graph && material.graph.images.length > 0 && <GraphImages material={material} diagnostics={diagnostics} />}
        <TextureSlots key={material.id} material={material} collapse={!!material.graph?.images.length} />
      </Section>
      {material.textures.length > 0 && <Hint>Values marked with a texture swatch multiply the texture.</Hint>}
    </div>
  );
}

function PackageHeightMaps({ material, disabled }: { material: SelectedMaterial; disabled: boolean }) {
  const names = material.materialXHeights!;
  const [name, setName] = useState(names[0]);
  const [busy, setBusy] = useState(false);
  return <div className="mat-package-height">
    <span className="field-label">Package height map</span>
    <Select label="Package height map" value={name} options={names.map(value => ({ value, label: value }))}
      disabled={disabled || busy} onChange={setName} />
    <button className="btn" disabled={disabled || busy} onClick={async () => {
      setBusy(true);
      try { await getEngine()?.setMaterialXHeight(material.id, name); }
      finally { setBusy(false); }
    }}>{busy ? 'Applying…' : 'Apply height map'}</button>
    <Hint>Not connected in MaterialX. Apply to enable displacement.</Hint>
  </div>;
}

function MaterialTools({ materialId }: { materialId: string }) {
  const graphEditing = useViewer((s) => s.ui.graphEditor);
  return <div className="mat-tools hide-m" role="group" aria-label="Material tools">
    {MATERIALX_IMPORT && <MaterialXImport materialId={materialId} />}
    <button className="icon-btn mat-tool mat-tool--graph sm"
      aria-label="Graph" aria-pressed={graphEditing} data-active={graphEditing || undefined}
      title={graphEditing ? 'Hide the node graph' : 'Edit the material node graph'}
      onClick={() => togglePanel('graph')}>
      <Workflow size={14} />
    </button>
  </div>;
}

/** Picks a MaterialX .zip, or a .mtlx with its textures; folders can be dropped on the viewport. */
function MaterialXImport({ materialId }: { materialId: string }) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <button className="icon-btn mat-tool mat-tool--import sm" disabled={busy}
        aria-label={busy ? 'Importing MaterialX' : 'Import MaterialX'} aria-busy={busy}
        title="Import MaterialX: a .zip package, or a .mtlx with its texture images. Folders can be dropped on the viewport."
        onClick={() => input.current?.click()}>
        {busy ? <LoaderCircle size={14} className="spin" /> : <FileUp size={14} />}
      </button>
      <input ref={input} type="file" hidden multiple accept=".mtlx,.zip,image/png,image/jpeg,image/webp,image/avif"
        onChange={async (e) => {
          const files = toPathedFiles(e.currentTarget.files ?? []);
          e.currentTarget.value = '';
          if (!files.length) return;
          setBusy(true);
          try { await getEngine()?.importMaterialX(materialId, files); }
          finally { setBusy(false); }
        }} />
    </>
  );
}

function ParamControl({
  param, values, textures, onChange, disabled, graph
}: {
  param: MaterialParam;
  values: MaterialValues;
  textures: Set<string>;
  onChange: (values: MaterialValues) => void;
  disabled?: boolean;
  /** Set when the graph drives this input on WebGPU but the current backend renders the value. */
  graph?: GraphInput;
}) {
  const badge = graph ? <GraphBadge input={graph} />
    : 'texture' in param && param.texture && textures.has(param.texture)
      ? <i className="tex" title="Multiplied by a texture" /> : null;
  if (param.kind === 'color') {
    const value = values[param.key] as [number, number, number];
    return <ColorField label={param.label} badge={badge} value={linearToHex(value)} disabled={disabled} onChange={(hex) => onChange({ [param.key]: hexToLinear(hex) })} />;
  }
  if (param.kind === 'boolean') {
    return (
      <Switch label={param.label} checked={Boolean(values[param.key])} disabled={disabled} onChange={(v) => onChange({ [param.key]: v })}>
        <span className="field-label">{param.label}{badge}</span>
      </Switch>
    );
  }
  return (
    <Scrub
      label={<>{param.label}{badge}</>}
      title={param.key === 'displacementScale' || param.key === 'displacementBias' ? param.key : param.label}
      value={Number(values[param.key])}
      min={param.min}
      max={param.max}
      step={param.step}
      unit={param.unit}
      format={param.key === 'displacementScale' || param.key === 'displacementBias' ? (value) => Number(value.toPrecision(6)).toString() : undefined}
      disabled={disabled}
      onChange={(v) => onChange({ [param.key]: v })}
    />
  );
}

/** `collapse` hides the empty slots behind one row, for materials whose graph owns the images. */
function TextureSlots({ material, collapse }: { material: SelectedMaterial; collapse?: boolean }) {
  const webgl = useViewer((s) => s.backend?.name === 'WebGL 2');
  const [showEmpty, setShowEmpty] = useState(false);
  const hideEmpty = collapse && !showEmpty;
  const slots = TEXTURE_SLOTS.filter(({ key }) => !hideEmpty || material.maps[key] !== undefined);
  const input = useRef<HTMLInputElement>(null);
  const target = useRef<TextureKey | null>(null);
  const [dropTarget, setDropTarget] = useState<TextureKey | null>(null);
  const wraps = [
    {value:'repeat' as const,label:'Repeat'},
    {value:'clamp-to-edge' as const,label:'Clamp to edge'},
    {value:'mirrored-repeat' as const,label:'Mirrored repeat'}
  ];
  const label = (slot: TextureKey) => TEXTURE_SLOTS.find((s) => s.key === slot)!.label;
  const upload = (slot: TextureKey, file: File | undefined) => {
    if (slot === 'displacementMap' && webgl) return;
    if (!file) return;
    const error = textureDropError([file]);
    if (error) return showToast(error, 'error');
    void getEngine()?.setMaterialTexture(material.id, slot, file, `${label(slot)} texture`);
  };
  return (
    <div className="tex-slots">
      {slots.map(({ key, label, hint }) => {
        const thumb = material.maps[key];
        const has = thumb !== undefined;
        const sampling = material.sampling[key];
        const disabled = key === 'displacementMap' && webgl;
        return (
          <div
            key={key}
            className="tex-slot"
            data-on={has || undefined}
            data-drop={dropTarget === key || undefined}
            onDragOver={(e) => {
              if (!e.dataTransfer.types.includes('Files')) return;
              e.preventDefault();
              if (!disabled) setDropTarget(key);
            }}
            onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropTarget((t) => (t === key ? null : t)); }}
            onDrop={(e) => {
              setDropTarget(null);
              // MaterialX packages (including texture sidecars) belong to the panel.
              if (isMaterialXDrop(toPathedFiles(e.dataTransfer.files)) || Array.from(e.dataTransfer.items).some(i => i.webkitGetAsEntry?.()?.isDirectory)) return;
              e.preventDefault();
              e.stopPropagation();
              setDropTarget(null);
              if (disabled) return showToast('Displacement requires WebGPU', 'error');
              const error = textureDropError(Array.from(e.dataTransfer.files));
              if (error) return showToast(error, 'error');
              upload(key, e.dataTransfer.files[0]);
            }}
          >
            <button className="tex-slot__thumb" title={has ? `Replace ${label.toLowerCase()} texture` : `Upload ${label.toLowerCase()} texture`}
              disabled={key === 'displacementMap' && webgl}
              aria-label={has ? `Replace ${label} texture` : `Upload ${label} texture`}
              onClick={() => { target.current = key; input.current?.click(); }}>
              {thumb ? <img src={thumb} alt="" /> : has ? <i className="tex" /> : <ImagePlus size={14} />}
            </button>
            <span className="tex-slot__label"><b>{label}</b><small>{hint}</small></span>
            {has && (
              <button className="icon-btn icon-btn--bare xs" title={`Remove ${label.toLowerCase()} texture`} aria-label={`Remove ${label} texture`}
                onClick={() => void getEngine()?.setMaterialTexture(material.id, key, null, `Remove ${label.toLowerCase()} texture`)}>
                <X size={12} />
              </button>
            )}
            {sampling && <details className="tex-slot__settings">
              <summary>Wrap &amp; repeat</summary>
              <div role="group" aria-label={`${label} texture sampling`}>
                <div className="tex-slot__wrap">
                  <div className="tex-slot__wrap-axis">
                    <span className="field-label">Wrap S</span>
                    <Select label={`${label} wrap S`} value={sampling.wrapS} options={wraps} disabled={disabled}
                      onChange={wrapS => getEngine()?.setMaterialTextureSampling(material.id,key,{wrapS},`${label} wrap S`)} />
                  </div>
                  <div className="tex-slot__wrap-axis">
                    <span className="field-label">Wrap T</span>
                    <Select label={`${label} wrap T`} value={sampling.wrapT} options={wraps} disabled={disabled}
                      onChange={wrapT => getEngine()?.setMaterialTextureSampling(material.id,key,{wrapT},`${label} wrap T`)} />
                  </div>
                </div>
                <div className="tex-slot__repeat">
                  {[0,1].map(axis => <NumberField key={axis} label={`Repeat ${axis===0?'S':'T'}`} value={sampling.uvScale[axis]} step={.1} disabled={disabled}
                    onChange={value => {
                      const uvScale:[number,number]=[...sampling.uvScale]; uvScale[axis]=value;
                      getEngine()?.setMaterialTextureSampling(material.id,key,{uvScale},`${label} repeat ${axis===0?'S':'T'}`,`${material.id}:${key}:repeat:${axis}`);
                    }} />)}
                </div>
              </div>
            </details>}
          </div>
        );
      })}
      <input ref={input} type="file" hidden accept={TEXTURE_ACCEPT}
        onChange={(e) => {
          if (target.current) upload(target.current, e.currentTarget.files?.[0]);
          e.currentTarget.value = '';
        }} />
      {hideEmpty ? slots.length < TEXTURE_SLOTS.length && (
        <button className="tex-slot tex-slot--add" onClick={() => setShowEmpty(true)}>
          <span className="tex-slot__thumb"><ImagePlus size={14} /></span>
          <span className="tex-slot__label"><b>Add texture slot</b></span>
        </button>
      ) : <Hint>Drop an image on a slot to replace its texture. Edits are kept for this model until another model is opened.</Hint>}
    </div>
  );
}

const paramLabel = (group: MaterialGroup, param: MaterialParam) =>
  group.id === 'base' || group.id === 'advanced' ? param.label : `${group.label} ${param.label.toLowerCase()}`;

const formatWeight = (w: number) => (w === 0 ? '0' : w.toFixed(2));

type GraphInput = NonNullable<SelectedMaterial['graph']>['inputs'][number];
type GraphState = NonNullable<ReturnType<NonNullable<ReturnType<typeof getEngine>>['getDiagnostics']>>['materialGraphs'];

/** Engine-wide graph compilation state, refreshed whenever the selection or render phase changes. */
export function useGraphDiagnostics(){
  const [state,setState]=useState<GraphState>();
  const material = useViewer(s => s.material);
  const phase = useViewer(s => s.stats.phase);
  useEffect(() => {
    const controller = new AbortController();
    // The viewer commits material edits on its next frame. Follow replacements
    // through the wait result, without polling compilation diagnostics.
    let frame = 0;
    const follow = () => {
      frame = requestAnimationFrame(() => {
        const engine = getEngine();
        if (!engine || controller.signal.aborted) return;
        setState(engine.getDiagnostics()?.materialGraphs);
        void engine.waitForMaterialGraphs({signal: controller.signal}).then(result => {
          if (controller.signal.aborted) return;
          setState(engine.getDiagnostics()?.materialGraphs);
          if (result.outcome === 'superseded') follow();
        });
      });
    };
    follow();
    return () => {controller.abort(); cancelAnimationFrame(frame);};
  }, [material, phase]);
  return state;
}

function MaterialGraphStatus({state:graph}:{state:GraphState}){
  const details=graph?.diagnostics.map(d=>`${d.node}${d.port?`.${d.port}`:''}: ${d.message}`).join('\n')??'';
  useEffect(()=>{if(details)console.warn(`Material graph diagnostics\n${details}`);},[details]);
  // Ready graphs need no notice; compiling and fallback read as a quiet status.
  if(!graph||(graph.status!=='compiling'&&graph.status!=='failed'))return null;
  const label=graph.status==='compiling'?'compiling graph…':'graph fallback';
  return <span role="status" title={details?`${details}\n(also in the console)`:undefined}>{` · ${label}`}</span>;
}

const messages = (list: MaterialGraphDiagnostic[]) => [...new Set(list.map(d => d.message))];

function GraphBadge({ input }: { input: GraphInput }) {
  return <i className="graph-badge" title={`${input.source} (WebGPU only)`}><Workflow size={10} /></i>;
}

const PARAM_LABELS = new Map(MATERIAL_GROUPS.flatMap(group => group.params.map(param => [param.key as string, paramLabel(group, param)])));
const humanize = (key: string) => key.replace(/[A-Z]/g, c => ` ${c.toLowerCase()}`).replace(/^./, c => c.toUpperCase());
const inputLabel = (key: string) => PARAM_LABELS.get(key) ?? humanize(key);
const GROUP_OF: Record<string, string> = { normal: 'base', baseWeight: 'base', specularColor: 'base' };
/** The panel group of a graph input, so inputs without a control sit beside related controls. */
const groupOf = (key: string) => MATERIAL_GROUPS.find(group => group.params.some(param => param.key === key))?.id
  ?? GROUP_OF[key] ?? MATERIAL_GROUPS.find(group => group.weight && key.startsWith(group.id))?.id ?? 'advanced';
/** The label inside a group, without the group's own prefix. */
const groupLabel = (key: string, group: MaterialGroup) =>
  humanize(group.id !== 'base' && key.startsWith(group.id) && key !== group.id ? key.slice(group.id.length) : key);

function replaceGraphImage(materialId: string, image: { node: string; port: string; name: string }, file: File | undefined) {
  if (!file) return;
  const error = textureDropError([file]);
  if (error) return showToast(error, 'error');
  void getEngine()?.setMaterialGraphImage(materialId, image.node, image.port, file, `Replace ${image.name}`);
}

/** Image names without the extension and the prefix all of them share, e.g. `Nero_Tiles_baseColor.png` → `baseColor`. */
function shortSource(source: string, names: string[]) {
  const stems = names.map(name => name.replace(/\.[^.]+$/, ''));
  let prefix = stems.length > 1 ? stems.reduce((a, b) => { let i = 0; while (i < a.length && a[i] === b[i]) i++; return a.slice(0, i); }) : '';
  prefix = prefix.slice(0, Math.max(prefix.lastIndexOf('_'), prefix.lastIndexOf('-'), prefix.lastIndexOf(' ')) + 1);
  return names.reduce((text, name, i) => text.split(name).join(stems[i].slice(prefix.length) || stems[i]), source);
}

function pickImage(onFile: (file: File | undefined) => void) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = TEXTURE_ACCEPT;
  input.onchange = () => onFile(input.files?.[0]);
  input.click();
}

/**
 * A graph-driven input in place of its control: the image it reads, its source
 * and a disconnect button that hands the input back to its control.
 */
function GraphLink({ material, input, label, fallback, diagnostics }: {
  material: SelectedMaterial; input: GraphInput; label: string; fallback: boolean; diagnostics: MaterialGraphDiagnostic[];
}) {
  const images = material.graph!.images.filter(image => image.feeds.includes(input.key));
  const nodes = new Set(input.nodes);
  const errors = messages(diagnostics.filter(d => d.node ? nodes.has(d.node) : d.port === input.terminal));
  const full = inputLabel(input.key);
  const image = images.length === 1 ? images[0] : undefined;
  return (
    <div className="graph-link" data-error={errors.length > 0 || undefined} data-fallback={fallback || undefined}
      title={`${input.source}${fallback ? ' (WebGPU only)' : ''}`}>
      <button className="graph-link__thumb" disabled={!image} aria-label={image ? `Replace ${image.name}` : undefined}
        title={image ? `Replace ${image.name}` : undefined}
        onClick={() => image && pickImage(file => replaceGraphImage(material.id, image, file))}>
        {images[0]?.thumb ? <img src={images[0].thumb} alt="" /> : <Workflow size={12} />}
      </button>
      <span className="graph-link__label">{label}</span>
      <span className="graph-link__source">{shortSource(input.source, material.graph!.images.map(image => image.name))}</span>
      <button className="graph-use" title={`Disconnect from the graph and edit ${full.toLowerCase()} here`} aria-label={`Use ${full.toLowerCase()} value`}
        onClick={() => getEngine()?.disconnectMaterialGraphInput(material.id, input.terminal, `Use ${full.toLowerCase()} value`)}>
        Use value
      </button>
      {errors.map(message => <small key={message} className="graph-error">{message}</small>)}
    </div>
  );
}

/** Images read by the material graph; replacing one keeps its color space and UV settings. */
function GraphImages({ material, diagnostics }: { material: SelectedMaterial; diagnostics: MaterialGraphDiagnostic[] }) {
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const replace = (image: { node: string; port: string; name: string }, file: File | undefined) => replaceGraphImage(material.id, image, file);
  return (
    <div className="tex-slots">
      {material.graph!.images.map(image => {
        const errors = messages(diagnostics.filter(d => d.node === image.node));
        return (
          <div key={`${image.node}.${image.port}`} className="tex-slot" data-on data-drop={dropTarget === image.node || undefined}
            onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDropTarget(image.node); } }}
            onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropTarget(t => (t === image.node ? null : t)); }}
            onDrop={(e) => {
              setDropTarget(null);
              if (isMaterialXDrop(toPathedFiles(e.dataTransfer.files))) return;
              e.preventDefault();
              e.stopPropagation();
              replace(image, e.dataTransfer.files[0]);
            }}>
            <button className="tex-slot__thumb" title={`Replace ${image.name}`} aria-label={`Replace ${image.name}`}
              onClick={() => pickImage(file => replace(image, file))}>
              {image.thumb ? <img src={image.thumb} alt="" /> : <i className="tex" />}
            </button>
            <span className="tex-slot__label">
              <b title={image.node}>{image.name}</b>
              <small>{image.feeds.map(inputLabel).join(', ')}</small>
            </span>
            <span />
            {errors.map(message => <small key={message} className="graph-error">{message}</small>)}
          </div>
        );
      })}
    </div>
  );
}

const shortNodeId = (id: string) => id.slice(id.lastIndexOf('/') + 1);
/** An input's name outside its section: base controls get the section name, e.g. `Base color`. */
const affectLabel = (key: string) => {
  const param = MATERIAL_GROUPS[0].params.find(item => item.key === key);
  return param && MATERIAL_GROUPS[0].id === 'base' ? `Base ${param.label.toLowerCase()}` : inputLabel(key);
};
const AXES = ['X', 'Y', 'Z', 'W'];

/**
 * The graph's editable values: the inputs a MaterialX author exposed, else the
 * most relevant node constants. Each lists the surface inputs it changes.
 */
function GraphParameters({ material, open, onOpenChange }: {
  material: SelectedMaterial; open: boolean; onOpenChange: (open: boolean) => void;
}) {
  const [all, setAll] = useState(false);
  const list = useMemo(() => {
    const graph = getEngine()?.materialGraph(material.id);
    return graph ? graphParameters(graph) : undefined;
  }, [material]);
  if (!list?.primary.length) return null;
  const set = (param: GraphParameterSummary, label: string, value: GraphParameterSummary['value']) => {
    const graph = getEngine()?.materialGraph(material.id);
    if (graph) getEngine()?.setMaterialGraph(material.id, setParameter(graph, param.node, param.port, value), label, `${material.id}:${param.node}.${param.port}`);
  };
  const shown = all ? [...list.primary, ...list.more] : list.primary;
  return (
    <Section title="Graph parameters" value={String(list.primary.length + list.more.length)} open={open} onOpenChange={onOpenChange}>
      {shown.map(param => {
        const label = param.label ?? (param.node.startsWith('surface/value/') && param.affects.length ? inputLabel(param.affects[0])
          : param.port === 'value' ? shortNodeId(param.node) : `${shortNodeId(param.node)} ${param.port}`);
        const affects = param.affects.map(affectLabel).join(' · ');
        return <div key={`${param.node}.${param.port}`} className="graph-param">
          <GraphParameterControl param={param} label={label} onChange={value => set(param, label, value)} />
          {affects && <small className="graph-param__affects" title={`Changes ${affects}`}>{affects}</small>}
        </div>;
      })}
      {list.more.length > 0 && <button className="btn" aria-expanded={all} onClick={() => setAll(value => !value)}>
        {all ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        {all ? 'Show fewer' : `Show ${list.more.length} more`}
      </button>}
    </Section>
  );
}

/** A slider range around the authored value: [0, 1] for unit values, else the next power of ten. */
function scrubRange(value: number) {
  const magnitude = Math.abs(value) <= 1 ? 1 : 10 ** Math.ceil(Math.log10(Math.abs(value)));
  return { min: value < 0 ? -magnitude : 0, max: magnitude };
}

function GraphNumber({ label, title, value, integer, onChange }: { label: string; title: string; value: number; integer?: boolean; onChange: (value: number) => void }) {
  // Fix the range while this control is mounted so dragging does not rescale it.
  const [range] = useState(() => scrubRange(value));
  return <Scrub label={label} title={title} value={value} min={Math.min(range.min, value)} max={Math.max(range.max, value)}
    step={integer ? 1 : undefined} format={integer ? undefined : (v) => Number(v.toPrecision(4)).toString()}
    onChange={(v) => onChange(integer ? Math.round(v) : v)} />;
}

function GraphParameterControl({ param, label, onChange }: {
  param: GraphParameterSummary; label: string; onChange: (value: GraphParameterSummary['value']) => void;
}) {
  const { type, value } = param;
  const title = `${param.node}.${param.port}`;
  if (type === 'boolean') return <Switch label={label} checked={Boolean(value)} onChange={onChange}><span className="field-label">{label}</span></Switch>;
  if (type === 'float' || type === 'integer') return <GraphNumber label={label} title={title} value={Number(value)} integer={type === 'integer'} onChange={onChange} />;
  const v = value as readonly number[];
  if (type === 'color3' || type === 'color4') {
    return <>
      <ColorField label={label} value={linearToHex([v[0], v[1], v[2]])}
        onChange={(hex) => onChange(type === 'color4' ? [...hexToLinear(hex), v[3] ?? 1] : hexToLinear(hex))} />
      {type === 'color4' && <GraphNumber label={`${label} alpha`} title={title} value={v[3] ?? 1} onChange={a => onChange([v[0], v[1], v[2], a])} />}
    </>;
  }
  return <>{v.map((x, i) => <GraphNumber key={i} label={`${label} ${AXES[i]}`} title={title} value={x} onChange={n => onChange(v.map((old, j) => (j === i ? n : old)))} />)}</>;
}
