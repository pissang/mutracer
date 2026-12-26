export class RenderError extends Error {
  constructor(cause, pointer, hint) {
    super(cause?.message ?? String(cause),{cause});
    this.name = 'RenderError';
    this.code = cause?.code ?? 2;
    this.pointer = cause?.pointer || pointer;
    this.hint = cause?.hint || hint;
  }
}
