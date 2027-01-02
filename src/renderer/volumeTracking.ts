// Shared bound for the two independently generated Web shader loops.
export const MAX_VOLUME_TRACKING_STEPS = 64;

// Only exhausted walks approximate the residual interval. Equal world-space
// strata cover empty prefixes without depending on the majorant's density.
export const VOLUME_TAIL_STRATA = 32;

// A ratio estimate can be exactly zero. Keep its guide weight finite.
export const VOLUME_GUIDE_TR_FLOOR = 1e-30;
