export type V3 = [number, number, number]
export interface KOBB { c: V3 | number[]; h: V3 | number[]; u: (V3 | number[])[] }
export function obbSAT(a: KOBB, b: KOBB): { penetration: number; axis: number[] | null }
export function obbDistance(a: KOBB, b: KOBB): { d: number; exact: boolean; overlap: boolean }
export function pointObbDistance(p: number[], o: KOBB): number
export function segmentObbDistance(p: number[], q: number[], o: KOBB): number
export function segmentSegmentDistance(p1: number[], q1: number[], p2: number[], q2: number[]): number
export function obbRotateAbout(o: KOBB, origin: number[], axis: number[], ang: number): KOBB
export function obbInflate(o: KOBB, e: number): KOBB
