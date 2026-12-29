import type { DiffRow, FocusHint, HistoryEntry, Rect } from '@4k7/schema';
import type { CompareAgainst, OverlayItem } from '@4k7/kernel';

/**
 * The Compare panel's logic (History → Compare, Compare with…), kept out of the components: what can
 * be compared with, how a project or a file becomes something to compare, what the canvases show while
 * a changeset is pending, and where a row of the list zooms to. Pure, unit-tested in compare.test.ts.
 * See docs/design/diff-overlay.md §3 and docs/design/ui.md §3.
 */

/** A comparison open in the panel: what the working copy is held against, and how the bar names it. */
export interface OpenCompare {
  against: CompareAgainst;
  /** "#12 Complete 3V3 buck", "as opened", "board-revA", "board-revA.twd.json". */
  label: string;
}

/** One entry of Compare with…: the design as opened, a project of the folder, or a file picked here. */
export type CompareChoice = { kind: 'opened'; label: string } | { kind: 'project'; id: string; label: string } | { kind: 'file'; label: string };

/**
 * What Compare with… offers: the design as opened, the other projects in the folder (only with the
 * server, which reads them), and a file picked in the tab (always). History steps have their own
 * Compare in the History list.
 */
export function compareChoices(projects: readonly { id: string }[], server: boolean, openId: string | null): CompareChoice[] {
  const folder = server ? projects.filter((p) => p.id !== openId).map((p): CompareChoice => ({ kind: 'project', id: p.id, label: p.id })) : [];
  return [{ kind: 'opened', label: 'As opened' }, ...folder, { kind: 'file', label: 'A file…' }];
}

/** History → Compare on a row: the design before that commit against now. */
export function historyCompare(h: Pick<HistoryEntry, 'id' | 'summary'>): OpenCompare {
  return { against: { history: h.id }, label: `#${h.id} ${h.summary}` };
}

/** A project of the folder, read through the server (`load`: disk.loadProject), as a file to compare with. */
export async function projectCompare(id: string, load: (id: string) => Promise<string | undefined>): Promise<OpenCompare | { error: string }> {
  try {
    const text = await load(id);
    if (text === undefined) return { error: `${id} is no longer in the projects folder.` };
    return { against: { file: text }, label: id };
  } catch (e) {
    return { error: `Could not read ${id}: ${(e as Error).message}.` };
  }
}

/** A file picked or dropped in the tab: its text, read in the tab; the kernel refuses it with its reason if it is not a design it reads. */
export function fileCompare(name: string, text: string): OpenCompare {
  return { against: { file: text }, label: name };
}

/**
 * What the canvases draw: a pending changeset wins (the comparison pauses, and its bar says so), and
 * the open comparison comes back after Accept or Reject. Null: nothing to compare.
 */
export function shownCompare(pending: boolean, open: OpenCompare | null): { against: CompareAgainst; paused: boolean } | null {
  if (pending) return { against: 'pending', paused: !!open };
  return open ? { against: open.against, paused: false } : null;
}

/** The two sides of a pair are the same when they say the same (a file by its text): asking again is not needed. */
export function sameAgainst(x: CompareAgainst | null, y: CompareAgainst | null): boolean {
  return JSON.stringify(x) === JSON.stringify(y);
}

/**
 * Where a row of the list zooms to (null: a row with nothing on the canvas, such as the spec or the
 * name). An entity that is in the current design goes by what the focus machinery knows (focus.ts): a
 * part by its refdes, on the board it is on now; a net by its id; a board by its id. One that is not
 * (removed), or a row the focus has no word for (a mate, a constraint, copper), zooms to the box round
 * its marks, on the view shown when it has marks there, on the board shown first.
 */
export function rowFocus(row: DiffRow, items: readonly OverlayItem[], view: 'sch' | 'lay', shownBoard: string): FocusHint | null {
  const mine = items.filter((i) => i.row === row.row);
  const key = row.row.slice(row.section.length + 1);
  if (row.change !== 'removed') {
    if (row.section === 'parts') {
      const on = mine.find((i) => i.view === 'board' && i.shape.t === 'frame');
      const board = on?.view === 'board' ? on.board : undefined;
      return { view: 'either', refs: [key], ...(board ? { board } : {}) };
    }
    if (row.section === 'nets') {
      const net = mine.find((i) => i.shape.t === 'net');
      if (net?.shape.t === 'net') return { view: 'either', net: net.shape.netId };
    }
    if (row.section === 'boards') return { view: 'board', board: key };
  }
  const boxed = mine.filter((i) => i.shape.t !== 'net');
  if (!boxed.length) return null;
  // the marks of one place: the view shown first, and on the board, the board shown
  const where = (i: OverlayItem) => (i.view === 'board' ? i.board : i.sheet);
  const rank = (i: OverlayItem) => (i.view === (view === 'lay' ? 'board' : 'schematic') ? 0 : 2) + (i.view === 'board' && i.board !== shownBoard ? 1 : 0);
  const best = boxed.reduce((x, y) => (rank(y) < rank(x) ? y : x));
  const rect = boxOf(boxed.filter((i) => i.view === best.view && where(i) === where(best)));
  if (best.view === 'board') return { view: 'board', board: best.board, boardRect: rect };
  return { view: 'schematic', ...(best.sheet ? { sheet: best.sheet } : {}), sheetRect: rect };
}

/** The box round the shapes of some overlay items (mm or mils, as they are). */
function boxOf(items: readonly OverlayItem[]): Rect {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  const add = (x: number, y: number, r = 0) => {
    x0 = Math.min(x0, x - r);
    y0 = Math.min(y0, y - r);
    x1 = Math.max(x1, x + r);
    y1 = Math.max(y1, y + r);
  };
  for (const { shape: s } of items) {
    if (s.t === 'frame' || s.t === 'ghost') {
      add(s.rect.x, s.rect.y);
      add(s.rect.x + s.rect.w, s.rect.y + s.rect.h);
    } else if (s.t === 'arrow') {
      add(s.from.x, s.from.y);
      add(s.to.x, s.to.y);
    } else if (s.t === 'pin') add(s.at.x, s.at.y);
    else if (s.t === 'track') for (let i = 0; i + 1 < s.pts.length; i += 2) add(s.pts[i]!, s.pts[i + 1]!);
    else if (s.t === 'via') add(s.x, s.y, s.d / 2);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
