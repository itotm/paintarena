import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compile, Debugger, Match, message, rulesForClass, type DebugMode, type Entrant, type Program } from "../src/index.ts";

const ROBOTS = new URL("../../../robots/", import.meta.url);
const robot = (name: string) => readFileSync(new URL(`en/${name}.pa`, ROBOTS), "utf8");
const UNLIMITED = rulesForClass("unlimited");

function build(src: string): Program {
  const r = compile(src, UNLIMITED);
  assert.ok(r.ok, r.diagnostics.map((d) => `${d.line}:${d.col} ${message(d.code, d.args)}`).join("\n"));
  return r.program!;
}

// yield, halt, runtime errors, recursion and cycle debts (scan with a wide
// beam costs more than a tick)
const QUIRKY = `
var n = 0;
var hist[4];
fn fact(k) { if (k <= 1) { return 1; } return k * fact(k - 1); }
fn main() {
  loop {
    n++;
    hist[n % 4] = fact(n % 6);
    if (n % 7 == 0) { yield(); }
    if (n % 11 == 0) { var z = 0; print(n / z); }
    var d = scan(n * 37, 10); var e = scan(n * 41, 10);
    if (d > 0) { throw(n * 37, d); }
    for (var i = 0; i < 3; i++) { hist[i] += i; }
    if (n == 300) { return 0; }
    drive(n * 13, 60);
  }
}`;

function hash(mem: Int32Array): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < mem.length; i++) h = Math.imul(h ^ mem[i], 0x01000193);
  return h;
}

function state(m: Match, withMemory: boolean) {
  return JSON.stringify({
    tick: m.tick, finished: m.finished,
    robots: m.robots.map((r) => [r.x, r.y, r.heading, r.speed, r.paint, r.out, r.halted, r.pc, r.sp, r.fp, r.balance, r.cycles, r.errors, r.reload, withMemory && hash(r.mem)]),
    balloons: m.balloons.map((b) => [b.owner, b.x, b.y, b.traveled]),
  });
}

/** Debugs robot `index` with the given steps and checks every tick against a match played normally. */
function checkSame(entrants: Entrant[], seed: number, index: number, next: (d: Debugger, k: number) => void) {
  const ref = new Match(entrants, { seed, rules: UNLIMITED });
  const d = new Debugger(entrants, { seed, rules: UNLIMITED }, index);
  let k = 0;
  while (!d.match.finished && d.ticks < 1500) {
    next(d, k++);
    if (d.inTick) continue;
    while (ref.tick < d.match.tick) ref.step();
    const mem = ref.tick % 50 === 0 || d.match.finished;
    assert.equal(state(d.match, mem), state(ref, mem), `seed ${seed}, robot ${index}, tick ${ref.tick}`);
  }
}

test("debugging gives the same match as playing it", () => {
  const groups = [
    ["first", "sprinkler", "wanderer", "chaser"],
    ["tracker", "marksman", "corner"],
    ["strategist", "mapper"],
    ["spiral", "circuit"],
  ];
  const modes: DebugMode[] = ["into", "over", "tick", "into", "over"];
  for (const [g, names] of groups.entries()) {
    const entrants: Entrant[] = [...names.map((n) => ({ name: n, program: build(robot(n)) })), { name: "quirky", program: build(QUIRKY) }].slice(0, 4);
    for (let index = 0; index < entrants.length; index++) {
      const lines = new Set(Array.from(entrants[index].program.lines).filter((_, i) => i % 5 === 0));
      checkSame(entrants, 100 + g, index, (d, k) => {
        if (k % 9 === 8) d.runTo(d.ticks + 3, lines);
        else d.step(modes[k % modes.length], k % 4 === 0 ? lines : undefined);
      });
    }
  }
});

test("a step goes to the next line, or into a function", () => {
  const src = [
    "var a = 0;",                  // 1
    "fn twice(x) {",               // 2
    "  var y = x * 2;",            // 3
    "  return y;",                 // 4
    "}",                           // 5
    "fn main() {",                 // 6
    "  a = twice(3);",             // 7
    "  a = a + 1;",                // 8
    "  for (var i = 0; i < 2; i++) { a += i; }", // 9
    "  print(a);",                 // 10
    "}",                           // 11
  ].join("\n");
  const run = (mode: DebugMode) => {
    const d = new Debugger([{ name: "t", program: build(src) }], { seed: 1 }, 0);
    const seen = [d.line];
    for (let i = 0; i < 20 && !d.idle; i++) { d.step(mode); seen.push(d.line); }
    return seen;
  };
  // the startup sets the global variables (line 1) and calls main (line 6);
  // the loop written on one line stops after each round; at the end main
  // goes back to the startup, which ends the program (line 0)
  assert.deepEqual(run("over"), [6, 1, 6, 7, 8, 9, 9, 9, 10, 11, 6, 0]);
  assert.deepEqual(run("into"), [6, 1, 6, 7, 2, 3, 4, 7, 8, 9, 9, 9, 10, 11, 6, 0]);
});

test("call stack and variables of the robot being debugged", () => {
  const src = "var g = 5;\nvar arr[3];\nfn f(p) {\n  var q = p + g;\n  arr[1] = q;\n  return q;\n}\nfn main() {\n  print(f(7));\n}";
  const d = new Debugger([{ name: "t", program: build(src) }], { seed: 1 }, 0);
  while (d.line !== 5) d.step("into");
  const stack = d.callStack();
  assert.deepEqual(stack.map((s) => [s.fn, s.line]), [["f", 5], ["main", 9]]);
  assert.deepEqual(d.locals(stack[0]).map((v) => [v.name, [...v.values]]), [["p", [7]], ["q", [12]]]);
  assert.deepEqual(d.globals().map((v) => [v.name, [...v.values]]), [["g", [5]], ["arr", [0, 0, 0]]]);
  d.step("over");
  assert.deepEqual([...d.globals()[1].values], [0, 12, 0]);
});

test("breakpoints, ticks and the limit", () => {
  const src = "var n = 0;\nfn main() {\n  loop {\n    n++;\n    if (n % 10 == 0) {\n      print(n);\n    }\n  }\n}";
  const program = build(src);
  const d = new Debugger([{ name: "t", program }], { seed: 1 }, 0, 40);
  assert.equal(d.runTo(1000, new Set([6])), "breakpoint");
  assert.equal(d.line, 6);
  assert.equal(d.globals()[0].values[0], 10);
  assert.equal(d.step("over", new Set([6])), "line");
  assert.equal(d.runTo(1000, new Set([6])), "breakpoint");
  assert.equal(d.globals()[0].values[0], 20);
  const t = d.ticks;
  assert.equal(d.step("tick"), "tick");
  assert.equal(d.ticks, t + 1);
  assert.equal(d.inTick, false);
  assert.equal(d.runTo(1000), "target");
  assert.equal(d.ticks, 40);
  assert.equal(d.step("into"), "end");
});
