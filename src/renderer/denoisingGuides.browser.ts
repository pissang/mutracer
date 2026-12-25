/** The spatial guide contract is the same for standalone and offline filters. */
export function usesOIDNGuides(filter?: {type: 'oidn' | 'jnlm'} | {type: 'custom'; oidnGuides?: boolean} | null) {
  return filter?.type === 'custom' ? filter.oidnGuides ?? false : filter?.type === 'oidn';
}

export function validateCustomGuides(filter: {oidnGuides?: boolean}) {
  if (filter.oidnGuides !== undefined && typeof filter.oidnGuides !== 'boolean') {
    throw new TypeError('oidnGuides must be a boolean.');
  }
}
