// Keep each page small enough for a close inspection of the grain.
export const graphs = {
  studio: ['anodized-aluminum','car-paint','denim','leather','marble','varnished-wood'],
  home: ['cork','rattan','terrazzo','zellige-tile','exposed-concrete','crackle-glaze'],
  fabric: ['knit-wool','silk-satin','herringbone-tweed','tartan-velvet','suede','woven-leather'],
  trim: ['quilted-leather','saddle-leather','crocodile','carbon-fiber','perforated-metal','damascus-steel'],
  street: ['wet-asphalt','lichen','rain-glass','chipped-paint','weathered-steel','patina-bronze'],
  metal: ['aircraft-aluminum','riveted-steel','galvanized-steel','hammered-copper','heat-tinted-titanium','holo-glitter'],
  craft: ['abalone','agate','kintsugi','guilloche-enamel','stained-glass','candle-wax'],
  tech: ['circuit-board','hex-plating','dragon-scales'],
};

export const surfaces = Object.values(graphs).flat();
