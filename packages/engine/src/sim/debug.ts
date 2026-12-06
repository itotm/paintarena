// Step-by-step execution of a match, to follow one robot's program line by
// line. The match is exactly the one Match.step() plays: the other robots
// and the physics run as usual, while the chosen robot runs one instruction
// at a time in between.

import { Match, type Entrant, type MatchOptions, type Robot } from "./match.ts";
import { runTick } from "../vm/cpu.ts";
import { Op, Sys } from "../vm/isa.ts";
import type { VarInfo } from "../vm/program.ts";

/**
 * How far a step goes: `into` to the next line, entering the functions it
 * calls; `over` to the next line of the same function; `tick` to the end of
 * the tick.
 */
export type DebugMode = "into" | "over" | "tick";

/** Why a run stopped. */
export type DebugStop =
  /** reached the next line */
  | "line"
  /** the tick ended */
  | "tick"
  /** reached a line with a breakpoint */
  | "breakpoint"
  /** reached the requested tick */
  | "target"
  /** runtime error: the robot starts again from main */
  | "error"
  /** the program ended (halt) */
  | "halt"
  /** the robot went out of the game */
  | "out"
  /** the robot no longer runs: a whole tick went by */
  | "idle"
  /** the match is over, or the limit has been reached */
  | "end";

/** A function being run, with its frame pointer. */
export interface DebugFrame { fn: string; line: number; fp: number }

/** A variable and its value (one entry per element for arrays). */
export interface DebugVar { name: string; line: number; size: number; values: Int32Array }

const RAN = 1, TICK_ENDED = 2;

export class Debugger {
  readonly match: Match;
  /** Index of the robot that runs one instruction at a time. */
  readonly index: number;
  /** Ticks beyond which it does not go (for example the length of a recorded replay). */
  readonly limit: number;
  /** Cycles the robot still has in the tick it is running; null between two ticks. */
  private rest: number | null = null;
  /** The robot runs its program in the current tick (it was not out or halted at its start). */
  private runs = false;

  constructor(entrants: Entrant[], opts: MatchOptions, index: number, limit = Infinity) {
    this.match = new Match(entrants, { ...opts, record: false, profile: false });
    this.index = index;
    this.limit = limit;
  }

  get robot(): Robot { return this.match.robots[this.index]; }
  /** True while the robot is in the middle of its tick. */
  get inTick(): boolean { return this.rest !== null; }
  /** Ticks completed, physics included: the state of the arena. */
  get ticks(): number { return this.match.tick - (this.rest === null ? 0 : 1); }
  /** Cycles left in the current tick, or that the robot will have at the start of the next; negative: a debt. */
  get cycles(): number { return this.rest ?? this.robot.balance + this.match.rules.cyclesPerTick; }
  /** Source line of the next instruction; 0 once the program has ended. */
  get line(): number { return this.robot.halted ? 0 : this.robot.program.lines[this.robot.pc]; }
  /** True if the robot no longer runs instructions. */
  get idle(): boolean { return this.robot.out || this.robot.halted; }
  /** True if it cannot go further. */
  get atEnd(): boolean { return this.match.finished || (this.rest === null && this.match.tick >= this.limit); }

  /**
   * Runs until the next stop: see DebugMode. A step always stops at the
   * lines with a breakpoint, when the robot gets an error or goes out of the
   * game, and when the match ends. A line that cannot finish within the
   * tick goes on in the next ones: meanwhile the match moves on.
   */
  step(mode: DebugMode, breakpoints: ReadonlySet<number> = new Set()): DebugStop {
    if (this.atEnd) return "end";
    const r = this.robot, lines = r.program.lines;
    const startLine = this.line, startFp = r.fp;
    let count = 0;
    for (;;) {
      const pc = r.pc, prevLine = lines[pc], errors = r.errors, wasOut = r.out, wasHalted = r.halted;
      const f = this.advance();
      if (r.errors !== errors) return "error";
      if (r.halted && !wasHalted) return "halt";
      if (r.out && !wasOut) return "out";
      if (this.match.finished) return "end";
      if (f & TICK_ENDED) {
        if (mode === "tick") return "tick";
        if (this.atEnd) return "end";
      }
      if (!(f & RAN)) {
        if (this.idle) return "idle";
        continue; // a tick spent paying the debt of cycles
      }
      count++;
      const line = lines[r.pc];
      if (line !== prevLine && breakpoints.has(line)) return "breakpoint";
      if (mode === "tick" || (mode === "over" && r.fp > startFp)) continue;
      if (line !== startLine) return "line";
      // a loop written on one line went round again
      if (r.pc <= pc && count > 1) return "line";
    }
  }

  /** Runs until `target` ticks have been completed, stopping earlier at breakpoints. */
  runTo(target: number, breakpoints: ReadonlySet<number> = new Set()): DebugStop {
    target = Math.min(target, this.limit);
    const r = this.robot, lines = r.program.lines;
    while (this.ticks < target) {
      if (this.match.finished) return "end";
      if (!breakpoints.size && this.rest === null) { this.match.step(); continue; }
      const prevLine = lines[r.pc];
      const f = this.advance();
      if (f & RAN && lines[r.pc] !== prevLine && breakpoints.has(lines[r.pc])) return "breakpoint";
    }
    return this.match.finished ? "end" : "target";
  }

  /** Functions being run, from the current one to main. */
  callStack(): DebugFrame[] {
    const r = this.robot, p = r.program, mem = r.mem;
    const out: DebugFrame[] = [];
    let pc = r.pc, fp = r.fp;
    while (out.length < 256) {
      const f = p.functions.find((x) => pc >= x.startPc && pc < x.endPc);
      if (!f) break; // startup code, before main
      out.push({ fn: f.name, line: p.lines[pc], fp });
      // the caller's return address and frame pointer follow the parameters
      const at = fp + f.params;
      if (at < p.globals || at + 1 >= mem.length) break;
      pc = mem[at];
      fp = mem[at + 1];
    }
    return out;
  }

  /** Global variables, in the order they are declared. */
  globals(): DebugVar[] {
    return this.robot.program.vars.filter((v) => v.fn === null).map((v) => this.read(v, 0));
  }

  /** Parameters and local variables of a function being run. */
  locals(frame: DebugFrame): DebugVar[] {
    return this.robot.program.vars.filter((v) => v.fn === frame.fn).map((v) => this.read(v, frame.fp));
  }

  private read(v: VarInfo, fp: number): DebugVar {
    const base = v.fn === null ? v.addr : fp + v.addr;
    return { name: v.name, line: v.line, size: v.size, values: this.robot.mem.slice(base, base + Math.max(1, v.size)) };
  }

  /**
   * Runs the robot's next instruction, starting the tick first or ending it
   * afterwards (the other robots, then the physics) as needed.
   */
  private advance(): number {
    const m = this.match, r = this.robot;
    let f = 0;
    if (this.rest === null) {
      m.beginTick();
      m.runRobots(0, this.index);
      this.runs = !this.idle;
      this.rest = this.runs ? r.balance + m.rules.cyclesPerTick : 0;
    }
    if (this.rest > 0 && !this.idle) { this.instruction(); f |= RAN; }
    if (this.rest! <= 0 || this.idle) {
      if (this.runs) r.balance = this.rest!;
      this.rest = null;
      m.runRobots(this.index + 1, m.robots.length);
      m.endTick();
      f |= TICK_ENDED;
    }
    return f;
  }

  private instruction(): void {
    const r = this.robot, code = r.program.code, i = r.pc * 3;
    const yields = code[i] === Op.SYS && code[i + 1] === Sys.yield;
    const errors = r.errors;
    // with a balance of 1 cycle runTick runs exactly one instruction, since
    // each costs at least 1; what is left (≤ 0) tells what it cost
    r.balance = 1;
    runTick(r, this.match, 0);
    let rest = this.rest! - (1 - r.balance);
    // yield, halt and errors give up the cycles left in the tick, as in runTick
    if ((yields || r.halted || r.errors !== errors) && rest > 0) { r.cycles += rest; rest = 0; }
    this.rest = rest;
  }
}
