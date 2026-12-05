import type { BootstrapOptions } from './dist/nest-public';

export function resolveStudioOptions(options?: BootstrapOptions): BootstrapOptions;
export function frontendBuild(env: string): unknown;
export function serverStart(options?: BootstrapOptions): Promise<unknown>;
