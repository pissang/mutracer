export function publicApiSymbols(headers: string[]): string[];
export function checkSdkExports(expected: string[], actual: string[]): void;
export function nativeLinkArguments(output: string, platform?: string): string[];
export function sdkLinkArguments(output: string): string[];
