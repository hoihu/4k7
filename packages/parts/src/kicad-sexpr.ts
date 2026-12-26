/**
 * A reader for KiCad's s-expression files (`.kicad_mod`, `.kicad_sym`, KiCad 5 to 10). A list is an
 * array; a quoted string is a string; a bare token is a number where it reads as one, else a string
 * (KiCad's keywords and KiCad 5's unquoted names). See docs/ROADMAP.md (X3).
 */

export type SNode = string | number | SNode[];

export class SexprError extends Error {}

const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r' };

/** Every top-level expression of a file. Throws a SexprError naming the line on malformed input. */
export function parseSexpr(src: string): SNode[] {
  const top: SNode[] = [];
  const stack: { list: SNode[]; line: number }[] = [];
  let line = 1;
  let i = 0;
  const push = (n: SNode) => (stack.length ? stack[stack.length - 1]!.list : top).push(n);
  while (i < src.length) {
    const c = src[i]!;
    if (c === '\n') {
      line++;
      i++;
    } else if (c === ' ' || c === '\t' || c === '\r') {
      i++;
    } else if (c === '(') {
      const list: SNode[] = [];
      push(list);
      stack.push({ list, line });
      i++;
    } else if (c === ')') {
      if (!stack.length) throw new SexprError(`unexpected ")" on line ${line}`);
      stack.pop();
      i++;
    } else if (c === '"') {
      const start = line;
      let s = '';
      i++;
      for (;;) {
        if (i >= src.length) throw new SexprError(`string opened on line ${start} is never closed`);
        const d = src[i]!;
        if (d === '"') break;
        if (d === '\\' && i + 1 < src.length) {
          const e = src[i + 1]!;
          s += ESCAPES[e] ?? e;
          i += 2;
          continue;
        }
        if (d === '\n') line++;
        s += d;
        i++;
      }
      i++;
      push(s);
    } else {
      let j = i;
      while (j < src.length && !/[\s()"]/.test(src[j]!)) j++;
      const tok = src.slice(i, j);
      push(NUMBER.test(tok) ? Number(tok) : tok);
      i = j;
    }
  }
  if (stack.length) throw new SexprError(`"(" on line ${stack[stack.length - 1]!.line} is never closed`);
  return top;
}

/** The head (first atom) of a list, or null. */
export const head = (n: SNode): string | null => (Array.isArray(n) && typeof n[0] === 'string' ? n[0] : null);

/** The children of a list headed `name`. */
export const children = (n: SNode[], name: string): SNode[][] => n.filter((c): c is SNode[] => Array.isArray(c) && c[0] === name);

/** The first child of a list headed `name`. */
export const child = (n: SNode[], name: string): SNode[] | undefined => children(n, name)[0];

/** A number at index i of a list, or undefined. */
export const num = (n: SNode[] | undefined, i: number): number | undefined => (n && typeof n[i] === 'number' ? (n[i] as number) : undefined);

/** An atom as text (a number as written in canonical form). */
export const text = (n: SNode | undefined): string | undefined => (typeof n === 'string' ? n : typeof n === 'number' ? String(n) : undefined);
