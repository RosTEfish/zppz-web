import "bun:sqlite";

declare module "bun:sqlite" {
  interface Statement<ReturnType = unknown, ParamsType extends unknown[] = unknown[]> {
    get(...params: unknown[]): ReturnType | null;
    all(...params: unknown[]): ReturnType[];
    run(...params: unknown[]): import("bun:sqlite").Changes;
    values(...params: unknown[]): unknown[][];
  }
}
