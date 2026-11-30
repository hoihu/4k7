/// <reference lib="webworker" />
/**
 * The netlist check of production files (@4k7/fab netcheck.ts) off the main thread: the files read
 * back, their copper drawn on a fine grid and held against the design, or against the netlist that
 * came with them. It takes about half a second on a 110 × 150 mm board of four layers. Given a board,
 * it makes the board's files itself first (the layout's checks, fabFindings.ts).
 */
import { checkBoardFiles, checkFabSet, checkFileSet, readFabFiles, type NetDesign } from '@4k7/fab';
import type { BoardView, FabLimits } from '@4k7/schema';

type Ask = { files: { name: string; content: string }[]; design: NetDesign; fresh: boolean; limits?: Partial<FabLimits> } | { board: BoardView };

self.onmessage = (e: MessageEvent<Ask>) => {
  const ask = e.data;
  try {
    // (with the fab's limits, as the export asks: the plated holes measured too, in the same read)
    const check = 'board' in ask ? checkBoardFiles(ask.board) : ask.limits ? checkFileSet(readFabFiles(ask.files), ask.design, ask.limits, { fresh: ask.fresh }) : checkFabSet(readFabFiles(ask.files), ask.design, { fresh: ask.fresh });
    self.postMessage({ check });
  } catch (err) {
    self.postMessage({ error: err instanceof Error ? err.message : String(err) });
  }
};
