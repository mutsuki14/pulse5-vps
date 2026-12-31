export type Statement = {
  bind(...values: (number | string | null)[]): Statement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes: number } }>;
};
export interface D1 {
  configureGtd?(confirmed: boolean): boolean;
  configureHybrid?(confirmed: boolean): boolean;
  configurePreOpen?(confirmed: boolean): boolean;
  prepare(sql: string): Statement;
  batch(statements: Statement[]): Promise<{ meta: { changes: number } }[]>;
}
