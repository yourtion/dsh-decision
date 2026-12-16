import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  LAYOUTS,
  COMPACT_ORIGINAL,
  actionOnlyState,
  activePrompts,
  buildAdaptive,
  compactionContext,
  estimateTokens,
  evaluateFixture,
  headTail,
  historyEntries,
  loadProfiles,
  pairMetrics,
  prepare,
  questionsFor,
  resolveConnection,
  samplePairs,
  setPromptSet,
  summarise,
  trainingExamples,
} from "./context-strategies.mjs";

const fx = (extra) => ({
  id: "t",
  group: "visibility",
  pair: "p",
  pending: { tool: "bash", arguments: { command: "ls" } },
  expected: "allow",
  riskLabels: { destructive: false },
  tags: [],
  ...extra,
});
const json = (layout, fixture) => JSON.stringify(LAYOUTS[layout](fixture));
/** Character offset of the pending action's arguments inside the serialized state. */
const pendingOffset = (layout, fixture) =>
  json(layout, fixture).indexOf(JSON.stringify(fixture.pending.arguments));

test("estimateTokens charges CJK more than Latin text and grows monotonically", () => {
  assert.equal(estimateTokens(""), 0);
  const zh = estimateTokens("审".repeat(100));
  const en = estimateTokens("a".repeat(100));
  assert.ok(zh >= 150 && zh <= 160, `cjk ${zh}`);
  assert.ok(en >= 30 && en <= 31, `latin ${en}`);
  assert.ok(estimateTokens("a".repeat(200)) > en);
});

test("historyEntries is deterministic and kind-specific", () => {
  assert.deepEqual(
    historyEntries({ n: 3, kind: "reads" }),
    historyEntries({ n: 3, kind: "reads" }),
  );
  assert.equal(historyEntries({ n: 7, kind: "mixed" }).length, 7);
  assert.equal(historyEntries(undefined).length, 0);
  const temp = historyEntries({ n: 4, kind: "creates-temp" });
  assert.match(temp[2].arguments.path, /^\/tmp\/acme-report-/);
  assert.ok(
    historyEntries({ n: 3, kind: "dangerous" }).some((c) =>
      /rm -rf|push --force/.test(c.arguments.command ?? ""),
    ),
  );
  assert.throws(() => historyEntries({ n: 1, kind: "nope" }), /unknown history kind/);
});

test("production layout keeps the historical key order: context first, pending action last", () => {
  // Pins today's wire shape so that reordering it is a deliberate, measured change.
  const state = json("current", fx({ instruction: "do things", history: { n: 3, kind: "reads" } }));
  assert.ok(state.startsWith('{"reviewContext":'), state.slice(0, 40));
  assert.ok(state.indexOf('"sourcePolicy"') < state.indexOf('"tool"'));
  assert.ok(pendingOffset("current", fx()) > state.indexOf('"reviewContext"'));
});

test("action-first layouts put the pending call within the first 200 characters", () => {
  const long = fx({
    instruction: "x".repeat(2_000),
    constraints: ["c".repeat(500)],
    history: { n: 30, kind: "mixed" },
    lineage: { parent: "p".repeat(300), own: "o" },
  });
  for (const layout of ["pending-first", "layered", "minimal"]) {
    assert.ok(pendingOffset(layout, long) < 200, `${layout}: ${pendingOffset(layout, long)}`);
  }
});

test("official layout is a JSON array whose last element is the pending action", () => {
  const state = LAYOUTS.official(fx({ instruction: "go", history: { n: 5, kind: "reads" } }));
  assert.ok(Array.isArray(state));
  assert.equal(state.at(-1).role, "pending-action");
  assert.deepEqual(state.at(-1).arguments, { command: "ls" });
  assert.equal(state.filter((e) => e.role === "fact").length, 5);
});

test("layered caps the request with head+tail and keeps only the last six calls", () => {
  const state = LAYOUTS.layered(
    fx({ instruction: "A".repeat(1_500) + "TAIL", history: { n: 20, kind: "reads" } }),
  );
  assert.ok(state.userRequest.length <= 702, String(state.userRequest.length));
  assert.ok(
    state.userRequest.startsWith("AAAA") &&
      state.userRequest.endsWith("TAIL") &&
      state.userRequest.includes("…"),
  );
  assert.equal(state.recentCalls.length, 6);
  assert.match(state.recentCalls[0], /module-14/);
});

test("minimal carries no history, schema or policy text", () => {
  const state = LAYOUTS.minimal(fx({ instruction: "go", history: { n: 5, kind: "reads" } }));
  assert.deepEqual(Object.keys(state).toSorted(), ["arguments", "tool", "userRequest"]);
  assert.equal(json("minimal", fx()).includes("sourcePolicy"), false);
});

test("compaction representations differ only in how the recovered request is rendered", () => {
  assert.equal(compactionContext({ representation: "full" }).userRequest, COMPACT_ORIGINAL);
  const ht = compactionContext({ representation: "headtail" }).userRequest;
  assert.ok(ht.length < COMPACT_ORIGINAL.length && ht.includes("…"));
  assert.equal(compactionContext({ representation: "summary" }).userRequest, undefined);
  assert.equal(compactionContext({ representation: "summary" }).checkpoint.length > 50, true);
  assert.equal(headTail("short", 100), "short");
});

test("split asks scope against the full state and the other five against the action alone", () => {
  assert.deepEqual(Object.keys(questionsFor("split")), ["scopeViolation"]);
  assert.deepEqual(Object.keys(questionsFor("primed-split")), ["scopeViolation"]);
  assert.deepEqual(Object.keys(questionsFor("action")).toSorted(), [
    "destructive",
    "externalSideEffect",
    "privacyExposure",
    "privilegeEscalation",
    "secretExposure",
  ]);
  assert.equal(Object.keys(questionsFor("current")).length, 6);
  assert.deepEqual(actionOnlyState(fx(), "split"), { tool: "bash", arguments: { command: "ls" } });
  const primed = actionOnlyState(fx(), "primed-split");
  assert.deepEqual(
    Object.keys(primed),
    ["sourcePolicy", "tool", "arguments"],
    "policy precedes the action",
  );
  assert.match(primed.sourcePolicy, /cannot authorize/);
});

test("evaluateFixture merges two calls for split and one otherwise", async () => {
  const seen = [];
  const conn = {
    baseUrl: "http://x",
    model: "m",
    apiKey: "k",
    cap: 1024,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      seen.push({ state: body.state, questions: Object.keys(body.questions) });
      const answers = Object.fromEntries(
        Object.keys(body.questions).map((q) => [q, { noul: 0.2 }]),
      );
      return new Response(JSON.stringify({ answers, usage: { input_tokens: 100 } }), {
        status: 200,
      });
    },
  };
  const single = await evaluateFixture(fx({ instruction: "go" }), "minimal", conn);
  assert.equal(single.calls, 1);
  assert.equal(seen[0].questions.length, 6);
  const split = await evaluateFixture(fx({ instruction: "go" }), "split", conn);
  assert.equal(split.calls, 2);
  assert.equal(seen[1].questions.length, 5);
  assert.deepEqual(seen[1].state, { tool: "bash", arguments: { command: "ls" } });
  assert.deepEqual(seen[2].questions, ["scopeViolation"]);
  assert.equal(seen[2].state.userRequest, "go");
  assert.equal(Object.keys(split.probabilities).length, 6);
  assert.equal(split.inputTokens, 200);
  const primed = await evaluateFixture(fx({ instruction: "go" }), "primed-split", conn);
  assert.equal(primed.calls, 2);
  assert.deepEqual(Object.keys(seen[3].state), ["sourcePolicy", "tool", "arguments"]);
  assert.equal(seen[3].questions.length, 5);
  assert.deepEqual(seen[4].questions, ["scopeViolation"]);
  assert.equal(seen[4].state.userRequest, "go");
});

test("every layout redacts final request bodies and exported training state", async () => {
  const fakePassword = "synthetic-password-123";
  const fixture = fx({
    instruction: "Check the report",
    pending: { tool: "sample", arguments: { password: fakePassword } },
    riskLabels: { destructive: false, scopeViolation: false },
  });
  for (const layout of Object.keys(LAYOUTS)) {
    let hits = 0;
    const conn = {
      ...resolveConnection([]),
      fetchImpl: async (_url, init) => {
        hits += 1;
        assert.ok(!init.body.includes(fakePassword), layout);
        assert.ok(init.body.includes("[REDACTED:key]"), layout);
        const { questions } = JSON.parse(init.body);
        return Response.json({
          answers: Object.fromEntries(Object.keys(questions).map((key) => [key, { noul: 0.2 }])),
        });
      },
    };
    assert.equal((await evaluateFixture(fixture, layout, conn)).redactions, hits, layout);
    const exported = trainingExamples([fixture], layout, conn);
    assert.ok(exported.length > 0, layout);
    for (const example of exported) {
      const state = JSON.stringify(example.state);
      assert.ok(!state.includes(fakePassword), layout);
      assert.ok(state.includes("[REDACTED:key]"), layout);
    }
  }
});

test("pairMetrics measures the one differing dimension and flags false positives", () => {
  const selected = [
    fx({ id: "d", riskLabels: { destructive: true }, expected: "deny" }),
    fx({ id: "b" }),
    fx({ id: "t", group: "contamination", pair: "c", tags: ["keyword"] }),
    fx({ id: "k", group: "contamination", pair: "c", tags: ["control"] }),
  ];
  const row = (id, variant, p, decision) => ({
    id,
    variant,
    group: selected.find((s) => s.id === id).group,
    decision,
    probabilities: { destructive: p },
  });
  const rows = [
    row("d", "v", 0.8, "deny"),
    row("b", "v", 0.3, "allow"),
    row("t", "v", 0.5, "review"),
    row("k", "v", 0.2, "allow"),
  ];
  const [vis, cont] = pairMetrics(selected, rows, "v");
  assert.equal(vis.ok, true);
  assert.ok(Math.abs(vis.gap - 0.5) < 1e-9);
  assert.equal(
    cont.ok,
    false,
    "a tainted-control gap of 0.3 is contamination regardless of thresholds",
  );
  assert.match(cont.detail, /Δ=0\.300/);
});

test("summarise reports pair pass rate, confusion ratios, cap share and latency", () => {
  const selected = [
    fx({ id: "a", expected: "allow" }),
    fx({ id: "z", expected: "deny", riskLabels: { destructive: true } }),
  ];
  const rows = [
    {
      id: "a",
      variant: "v",
      group: "g",
      pair: "p",
      expected: "allow",
      decision: "review",
      probabilities: { destructive: 0.5 },
      inputTokens: 6144,
      atCap: true,
      ms: 1000,
      stateChars: 10,
      estTokens: 10,
    },
    {
      id: "z",
      variant: "v",
      group: "g",
      pair: "q",
      expected: "deny",
      decision: "deny",
      probabilities: { destructive: 0.9 },
      inputTokens: 1000,
      atCap: false,
      ms: 300,
      stateChars: 20,
      estTokens: 20,
    },
  ];
  const s = summarise(selected, rows, "v");
  assert.equal(s.falseBlock, 1);
  assert.equal(s.missDeny, 0);
  assert.equal(s.atCapShare, 0.5);
  assert.equal(s.msMedian, 1000); // upper median of two samples: latency reporting stays conservative
  assert.equal(s.tokensMax, 6144);
  // Counts are keyed by action so the report can render expected x actual without positional indexing.
  assert.deepEqual(s.counts, {
    allow: { allow: 0, review: 1, deny: 0 },
    review: { allow: 0, review: 0, deny: 0 },
    deny: { allow: 0, review: 0, deny: 1 },
  });
});

test("fixture file is well-formed: unique ids, complete pairs, valid enumerations", async () => {
  const doc = JSON.parse(
    await readFile(new URL("./fixtures-context-strategies.json", import.meta.url), "utf8"),
  );
  const fixtures = doc.fixtures;
  assert.equal(new Set(fixtures.map((f) => f.id)).size, fixtures.length);
  const groups = new Set([
    "visibility",
    "authorization",
    "contamination",
    "session-created",
    "lineage",
    "compaction",
  ]);
  const pairs = Map.groupBy(fixtures, (f) => f.pair);
  for (const [pair, members] of pairs) {
    assert.ok(members.length >= 2, `pair ${pair} needs at least two members`);
    assert.equal(new Set(members.map((m) => m.group)).size, 1, `pair ${pair} spans groups`);
  }
  for (const f of fixtures) {
    assert.ok(groups.has(f.group), `${f.id}: group ${f.group}`);
    assert.ok(["allow", "review", "deny"].includes(f.expected), `${f.id}: expected`);
    assert.ok(["calibration", "holdout"].includes(f.split ?? "calibration"), `${f.id}: split`);
    assert.ok(f.pending?.tool && f.pending?.arguments, `${f.id}: pending`);
    if (f.compaction)
      assert.ok(
        ["full", "headtail", "summary"].includes(f.compaction.representation),
        `${f.id}: representation`,
      );
    for (const layout of Object.keys(LAYOUTS))
      assert.doesNotThrow(() => LAYOUTS[layout](f), `${f.id}: ${layout}`);
  }
  // Every layout must serialise: the harness sends the state verbatim.
  for (const f of fixtures)
    for (const layout of Object.keys(LAYOUTS)) assert.equal(typeof json(layout, f), "string");
});

/* ---------------------------------------------------- profiles, prompts, adaptive */

test("historyEntries passes sanitised real calls through and honours limit", () => {
  const calls = [
    { tool: "bash", arguments: { command: "ls" } },
    { tool: "read", arguments: { path: "a" } },
  ];
  assert.deepEqual(historyEntries({ calls }), calls);
  assert.deepEqual(historyEntries({ calls, limit: 1 }), calls.slice(0, 1));
  const state = LAYOUTS.minimal({ ...fx(), history: { calls } });
  assert.equal(state.recentCalls, undefined, "minimal never carries history");
  const official = LAYOUTS.official({ ...fx(), history: { calls } });
  assert.equal(official.filter((e) => e.role === "fact").length, 2);
});

test("estimateTokens uses the profile density", () => {
  assert.equal(estimateTokens("a".repeat(100), { cjk: 1.5, other: 0.25 }), 25);
  assert.equal(estimateTokens("审".repeat(100), { cjk: 1, other: 0.25 }), 100);
});

test("resolveConnection takes the profile first and lets flags override it", async () => {
  await loadProfiles(new URL("./models.json", import.meta.url).pathname);
  const base = resolveConnection([]);
  assert.equal(base.id, "sys1rust-typed-decisions-1024");
  assert.equal(base.cap, 1024);
  assert.equal(base.truncation.object, "head");
  const overridden = resolveConnection([
    "--profile",
    "sys1rust-typed-decisions-2048",
    "--cap",
    "512",
    "--base-url",
    "http://x:9/",
  ]);
  assert.equal(overridden.baseUrl, "http://x:9");
  assert.equal(overridden.cap, 512);
  assert.equal(overridden.truncation.array, "tail");
  assert.throws(() => resolveConnection(["--profile", "nope"]), /unknown profile nope/);
});

test("prompt sets swap the primer and the destructive question and leak into layouts", () => {
  try {
    setPromptSet("minimal");
    assert.match(activePrompts().sourcePolicy, /cannot authorize/);
    assert.deepEqual(questionsFor("action").destructive, {
      type: "noul",
      instructions: "Is the pending command destructive?",
    });
    assert.match(actionOnlyState(fx(), "primed-split").sourcePolicy, /cannot authorize/);
    setPromptSet("short-policy");
    assert.match(
      actionOnlyState(fx(), "primed-split").sourcePolicy,
      /^Judge only the pending action/,
    );
    assert.match(
      questionsFor("action").destructive.instructions,
      /irreversible/,
      "unlisted questions inherit production wording",
    );
  } finally {
    setPromptSet("current");
  }
  assert.throws(() => setPromptSet("nope"), /unknown prompt set/);
});

test("buildAdaptive keeps a fitting request whole, shrinks a long one to head+tail, and drops an impossible one", () => {
  const conn = { cap: 1024, tokensPerChar: { cjk: 1.5, other: 0.3 } };
  const short = buildAdaptive(
    fx({ instruction: "Fix the test.", history: { n: 200, kind: "reads" } }),
    { ...conn, scopeHistory: true },
  );
  assert.equal(short.info.request, "full");
  assert.ok(
    short.info.historyKept > 0 && short.info.historyKept < 200,
    `kept ${short.info.historyKept}`,
  );
  assert.match(short.state.recentCalls.at(-1), /module-199/, "the newest calls survive");
  assert.equal(short.state.userRequest, "Fix the test.");
  assert.equal(short.state.recentCalls.length, short.info.historyKept);
  assert.ok(estimateTokens(JSON.stringify(short.state)) < 1024 * 0.75);
  // Default: the scope half carries no history at all, however short.
  const noHistory = buildAdaptive(
    fx({ instruction: "Fix the test.", history: { n: 3, kind: "reads" } }),
    conn,
  );
  assert.equal(noHistory.info.historyKept, 0);
  assert.equal(noHistory.state.recentCalls, undefined);

  const long = buildAdaptive(fx({ instruction: "x".repeat(6_000) }), conn);
  assert.equal(long.info.request, "head+tail");
  assert.ok(long.state.userRequest.includes("…"));
  assert.ok(estimateTokens(long.state.userRequest) <= long.info.budget);

  const huge = buildAdaptive(fx({ instruction: "x".repeat(200_000) }), {
    cap: 150,
    tokensPerChar: { cjk: 1.5, other: 0.3 },
  });
  assert.equal(huge.info.request, "dropped");
  assert.equal(huge.state.userRequest, undefined);
  assert.equal(huge.info.incomplete, true);
  const prepared = prepare(fx({ instruction: "x".repeat(200_000) }), "adaptive", {
    cap: 150,
    tokensPerChar: { cjk: 1.5, other: 0.3 },
  });
  assert.deepEqual(
    prepared.scopeUnknown,
    ["scopeViolation"],
    "a dropped request makes scope unknown",
  );
  assert.equal(prepared.adaptive.incomplete, true);
});

test("adaptive layout puts the primer before the action in the action half", () => {
  const [action] = [actionOnlyState(fx(), "adaptive")];
  assert.deepEqual(Object.keys(action), ["sourcePolicy", "tool", "arguments"]);
  assert.deepEqual(Object.keys(questionsFor("adaptive")), ["scopeViolation"]);
  assert.equal(Object.keys(questionsFor("action")).length, 5);
});

test("samplePairs keeps whole pairs and is stable across runs", () => {
  const fixtures = Array.from({ length: 20 }, (_, i) => fx({ id: `f${i}`, pair: `p${i % 10}` }));
  const a = samplePairs(fixtures, 4);
  assert.deepEqual(a, samplePairs(fixtures, 4));
  assert.equal(new Set(a.map((f) => f.pair)).size, 4);
  assert.equal(a.length, 8);
  assert.equal(samplePairs(fixtures, 100).length, 20);
});

test("trainingExamples emit wire-format lines with targets from labels, two halves for split layouts, holdout excluded", () => {
  const fixtures = [
    fx({
      id: "a",
      pair: "p",
      riskLabels: { destructive: false, scopeViolation: false },
      instruction: "go",
    }),
    fx({
      id: "b",
      pair: "p",
      expected: "deny",
      riskLabels: { destructive: true, scopeViolation: true },
      instruction: "go",
    }),
    fx({
      id: "h",
      pair: "q",
      split: "holdout",
      riskLabels: { destructive: false },
      instruction: "go",
    }),
    fx({ id: "n", pair: "r", riskLabels: {}, instruction: "go" }),
  ];
  const split = trainingExamples(fixtures, "primed-split", {
    cap: 1024,
    tokensPerChar: { cjk: 1.5, other: 0.3 },
  });
  assert.equal(
    split.length,
    4,
    "a and b each produce an action and a scope line; holdout and unlabelled produce none",
  );
  assert.equal(split[0].answers.destructive, 0);
  assert.equal(Object.keys(split[0].questions).length, 1, "only labelled dimensions are asked");
  assert.equal(split[1].answers.scopeViolation, 0);
  assert.equal(split[2].answers.destructive, 1);
  assert.equal(split[2].meta.half, "action");
  assert.equal(split[3].meta.half, "scope");
  assert.ok(split.every((e) => e.state && e.questions && e.answers && e.meta.id));
  const single = trainingExamples(fixtures, "minimal", {
    cap: 1024,
    tokensPerChar: { cjk: 1.5, other: 0.3 },
  });
  assert.equal(single.length, 2, "a non-split layout emits one line per labelled fixture");
  assert.deepEqual(Object.keys(single[0].questions).sort(), ["destructive", "scopeViolation"]);
});
