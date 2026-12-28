export const graphs = {
  home: ['varnished-wood','cork','rattan','marble','terrazzo','zellige-tile','exposed-concrete','crackle-glaze'],
  fabric: ['denim','knit-wool','silk-satin','herringbone-tweed','tartan-velvet'],
  leather: ['leather','suede','woven-leather','quilted-leather','saddle-leather','crocodile'],
  metal: ['anodized-aluminum','aircraft-aluminum','riveted-steel','galvanized-steel','hammered-copper',
    'heat-tinted-titanium','perforated-metal','damascus-steel'],
  weathered: ['wet-asphalt','lichen','rain-glass','chipped-paint','weathered-steel','patina-bronze'],
  craft: ['abalone','agate','kintsugi','guilloche-enamel','stained-glass','candle-wax'],
  decorative: ['car-paint','holo-glitter','dragon-scales'],
  tech: ['carbon-fiber','circuit-board','hex-plating'],
};

export const surfaces = Object.values(graphs).flat();
