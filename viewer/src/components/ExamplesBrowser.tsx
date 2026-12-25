import { retryThumbnail } from '../engine/githubMirror';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Dialog, DialogTrigger, Popover, Tabs, TabList, Tab, TabPanel } from 'react-aria-components';
import { ChevronDown, ExternalLink, Pin, PinOff, Sparkles } from 'lucide-react';
import { setUi, useViewer } from '../store';
import { getEngine } from '../engine/ViewerEngine';
import { revealPanel } from './layout/panels';
import { MODEL_PRESETS, type ModelPreset } from '../engine/presets';
import { RESEARCH_SCENES_SOURCE } from '../engine/researchModelPresets';
import { EXAMPLE_FEATURES, EXAMPLE_KINDS, FEATURE_HINTS, type ExampleFeature, type ExampleKind } from '../engine/exampleTags';

export function ExamplesMenu({ mobile }: { mobile: boolean }) {
  const ui = useViewer((s) => s.ui);
  if (ui.examplesPinned && !mobile) {
    return (
      <Button id="examples-trigger" className="btn" aria-label="Examples" aria-controls="examples-panel"
        onPress={() => {
          revealPanel('examples');
          requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('#examples-panel button')?.focus());
        }}>
        <Sparkles size={15} /><span className="hide-xs">Examples</span><Pin size={13} />
      </Button>
    );
  }
  return (
    <DialogTrigger isOpen={ui.examplesOpen} onOpenChange={(examplesOpen) => setUi({ examplesOpen })}>
      <Button id="examples-trigger" className="btn" aria-label="Examples">
        <Sparkles size={15} /><span className="hide-xs">Examples</span><ChevronDown size={13} className="chev" />
      </Button>
      <Popover className="popover examples" offset={8}>
        <Dialog aria-label="Examples">
          <ExamplesBrowser onChoose={() => setUi({ examplesOpen: false })} action={!mobile &&
            <button className="icon-btn icon-btn--bare sm" aria-label="Pin to right panel" title="Pin to right panel"
              onClick={() => setUi({ examplesPinned: true, examplesOpen: false })}>
              <Pin size={15} />
            </button>} />
        </Dialog>
      </Popover>
    </DialogTrigger>
  );
}

export function ExamplesPanel() {
  const unpin = useRef<HTMLButtonElement>(null);
  useEffect(() => { unpin.current?.focus(); }, []);
  return (
    <section id="examples-panel" className="panel examples-panel" aria-label="Examples">
      <div className="insp-head">
        <span className="badge"><Sparkles size={16} /></span>
        <div className="copy"><strong>Examples</strong></div>
        <button ref={unpin} className="icon-btn icon-btn--bare sm" aria-label="Unpin examples" title="Unpin examples"
          onClick={() => setUi({ examplesPinned: false, examplesOpen: true })}><PinOff size={15} /></button>
      </div>
      <div className="examples-panel__body"><ExamplesBrowser /></div>
    </section>
  );
}

function ExamplesBrowser({ onChoose, action }: { onChoose?: () => void; action?: ReactNode }) {
  const current = useViewer((s) => s.model?.presetId);
  const collection = useViewer((s) => s.ui.examplesCollection) ?? (current?.startsWith('research-') ? 'research' : 'models');
  return (
    <Tabs className="example-tabs" selectedKey={collection}
      onSelectionChange={(key) => setUi({ examplesCollection: key === 'research' ? 'research' : 'models' })}>
      <div className="example-tabs__bar">
        <TabList aria-label="Example collections" className="example-tabs__list">
          <Tab id="models">MuTracer collection</Tab>
          <Tab id="research">
            <span title="Independently maintained by glTF Research Scenes contributors">glTF Research Scenes</span>
            <ExternalLink size={12} aria-hidden="true" />
          </Tab>
        </TabList>
        {action}
      </div>
      {(['models', 'research'] as const).map((category) => (
        <TabPanel key={category} id={category}>
          {category === 'research' && <p className="hint example-note">
            <a href={RESEARCH_SCENES_SOURCE} target="_blank" rel="noopener noreferrer">glTF conversions by ErfanMo77 ↗</a>
            {' · '}Original scene lighting; large scenes need more memory.
          </p>}
          <ExampleSections category={category} current={current} onChoose={onChoose} />
        </TabPanel>
      ))}
    </Tabs>
  );
}

function ExampleSections({ category, current, onChoose }: { category: 'models' | 'research'; current?: string | null; onChoose?: () => void }) {
  const [feature, setFeature] = useState<ExampleFeature>();
  const presets = MODEL_PRESETS.filter((preset) => (preset.category === 'research') === (category === 'research'));
  const features = EXAMPLE_FEATURES.filter((f) => presets.some((preset) => preset.tags.includes(f)));
  const shown = feature ? presets.filter((preset) => preset.tags.includes(feature)) : presets;
  return (
    <>
      <div className="ex-filter" role="group" aria-label="Filter by feature">
        {features.map((f) => (
          <button key={f} className="ex-chip" aria-pressed={feature === f} title={FEATURE_HINTS[f]}
            onClick={() => setFeature(feature === f ? undefined : f)}>{f}</button>
        ))}
      </div>
      {(Object.keys(EXAMPLE_KINDS) as ExampleKind[]).map((kind) => {
        const group = shown.filter((preset) => preset.kind === kind);
        return group.length > 0 && (
          <section key={kind} className="ex-section" aria-label={EXAMPLE_KINDS[kind]}>
            <h3>{EXAMPLE_KINDS[kind]}<span>{group.length}</span></h3>
            <ExamplesGrid>
              {group.map((preset) => (
                <div key={preset.id} className="ex-entry">
                  <button className="ex" data-on={current === preset.id || undefined} aria-pressed={current === preset.id}
                    onClick={() => { void getEngine()?.loadPreset(preset.id); onChoose?.(); }}>
                    <span className="thumb"><img src={preset.thumbnail} alt="" loading="lazy" onError={event => retryThumbnail(event.currentTarget)} />
                      {formatLabel(preset) && <span className="kind" data-kind={preset.format}>{formatLabel(preset)}</span>}</span>
                    <div>
                      <b>{preset.name}</b>
                      {preset.tags.length > 0 && <span className="ex-tags" title={preset.tags.join(' · ')}>{preset.tags.map((tag) => <span key={tag}>{tag}</span>)}</span>}
                      <small>{preset.license}{preset.sizeMB ? ` · ${preset.sizeMB} MB` : ''}</small>
                    </div>
                  </button>
                  {category === 'research' && <div className="ex-links">
                    <a href={preset.originalSceneUrl} target="_blank" rel="noopener noreferrer">{preset.credit}</a>
                    <a href={preset.sourceUrl} target="_blank" rel="noopener noreferrer" aria-label={`${preset.name} glTF source`}>glTF ↗</a>
                    <a href={preset.licenseUrl} target="_blank" rel="noopener noreferrer" aria-label={`${preset.name} license`}>License ↗</a>
                  </div>}
                </div>
              ))}
            </ExamplesGrid>
          </section>
        );
      })}
    </>
  );
}

function formatLabel({ format, url }: ModelPreset) {
  if (format === 'sketch') return 'Sketch';
  if (url) return /\.gltf(\?|$)/.test(url) ? 'glTF' : 'GLB';
}

function ExamplesGrid({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const grid = ref.current!;
    const style = getComputedStyle(grid);
    const maxWidth = parseFloat(style.getPropertyValue('--ex-card-max-width'));
    const gap = parseFloat(style.columnGap);
    const resize = (width: number) => {
      // Round up so equal-width columns fill the panel without enlarging thumbnails.
      const columns = Math.max(1, Math.ceil((width + gap) / (maxWidth + gap)));
      grid.style.gridTemplateColumns = `repeat(${columns}, minmax(0, 1fr))`;
    };
    resize(grid.getBoundingClientRect().width);
    const observer = new ResizeObserver(([entry]) => resize(entry.contentRect.width));
    observer.observe(grid);
    return () => observer.disconnect();
  }, []);
  return <div ref={ref} className="ex-grid">{children}</div>;
}
