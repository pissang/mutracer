type Compiler = (compiler: string, args: string[], options: {env: NodeJS.ProcessEnv}, matrixPrecision?: boolean) => {
  status: number | null; stdout?: string; stderr?: string; cache?: 'hit' | 'miss'; nativeMatrixPrecision?: number;
};
export function hashTree(directory: string, files: string[], settings: unknown): string;
export function cachedCompiler(spawnCompiler: Compiler, fingerprint?: (compiler: string, env: NodeJS.ProcessEnv) => string | undefined): Compiler;
export function aotKey(compiler: string, env: NodeJS.ProcessEnv): string | undefined;
