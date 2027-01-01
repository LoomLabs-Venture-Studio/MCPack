export declare const MAX_OBJECTS: number;
export declare function checkStripeKey(key: string): void;
export declare function checkKeys(stripe: string, linear: string): void;
export declare function checkProject(
  workspace: string,
  name: string,
  projects: readonly { readonly id: string; readonly name: string; readonly teams: { readonly nodes: readonly { readonly id: string }[] } }[],
): { projectId: string; teamId: string; project: string };
export declare function createBudget(): { used: { linear: number; stripe: number }; take(kind: 'linear' | 'stripe'): void };
export declare function checkRemoteCall(tool: string, args?: Record<string, unknown>, linear?: { projectId: string; teamId: string; name: string }): void;
export declare function createScanner(secrets: readonly string[]): { found: boolean; has(data: string | Buffer): boolean; clean(text: string): string };
export declare function shapeProblem(schema: unknown, args: Record<string, unknown>): string | undefined;
