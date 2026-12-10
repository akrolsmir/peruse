// Blind LLM-judge: for several time windows, show raw verbatim ASR + shuffled anonymized candidates.
import { chat } from "./or";
const [judgeModel, outPath, ...files] = process.argv.slice(2);
const asr = JSON.parse(
  await Bun.file(process.env.REF ?? "out/asr_mai_single.json").text(),
).segments; // un-hinted raw, as reference
const cands = await Promise.all(files.map(async (f) => JSON.parse(await Bun.file(f).text())));
const WINDOWS = (process.env.WINDOWS ?? "300-470,1250-1420,2300-2470,3350-3520")
  .split(",")
  .map((w) => w.split("-").map(Number));
function seeded(seed: number) {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
}
const results: any[] = [];
await Promise.all(
  WINDOWS.map(async ([a, b], wi) => {
    const raw = asr
      .filter((s: any) => s.start >= a && s.start < b)
      .map((s: any) => `[${s.start.toFixed(0)}] ${s.speaker}: ${s.text}`)
      .join("\n");
    const rnd = seeded(wi + 7);
    const order = cands.map((_, i) => i).sort(() => rnd() - 0.5);
    const blocks = order
      .map((ci, k) => {
        const ps = cands[ci].paragraphs.filter((p: any) => p.start >= a - 2 && p.start < b);
        return `### Candidate ${String.fromCharCode(65 + k)}\n${ps.map((p: any) => `${p.speaker}: ${p.text}`).join("\n\n")}`;
      })
      .join("\n\n");
    const prompt = `You are judging edited podcast transcripts. Below is a raw, verbatim machine transcript of a ~3 minute excerpt (speaker labels SPEAKER_xx; the ASR itself can mishear names and words), followed by ${cands.length} edited versions of the same excerpt (edges may differ slightly; ignore boundary differences).

Context: ${process.env.JUDGE_CTX ?? `podcast "Austin, Katja, and David: on AI safety comms, movement-building, affordances". Speakers are Austin Chen, Katja Grace, and David.`}

The goal of editing: a transcript that is a pleasure to read (fillers, false starts and crosstalk cleaned up, good paragraphs) while preserving the core meaning of what each speaker said, in their own voice. Penalize: dropped content or ideas, changed meaning, invented content, over-condensing into summary, wrong speaker attribution, uncorrected ASR errors, leftover verbal clutter, choppy fragments.

Score each candidate 1-10 on:
- readability
- faithfulness (meaning preserved, nothing important dropped/added)
- accuracy (names, terms, speaker attribution, fixing ASR errors correctly)
- overall
and give a one-sentence note naming its most serious problem. Be discriminating; use the full range.

Return JSON: {"scores": {"A": {"readability":n,"faithfulness":n,"accuracy":n,"overall":n,"note":"..."}, ...}}

## Raw transcript
${raw}

${blocks}`;
    const r = await chat(judgeModel, [{ role: "user", content: prompt }], {
      response_format: { type: "json_object" },
      max_tokens: 16000,
    });
    const j = JSON.parse(r.content.replace(/^```(json)?|```$/g, ""));
    order.forEach((ci, k) =>
      results.push({
        window: wi,
        setup: cands[ci].setup,
        ...j.scores[String.fromCharCode(65 + k)],
      }),
    );
    console.error(`window ${wi} done (${Math.round(r.ms)}ms, $${r.usage?.cost?.toFixed(3)})`);
  }),
);
await Bun.write(outPath, JSON.stringify(results, null, 1));
const K = ["readability", "faithfulness", "accuracy", "overall"];
const agg: Record<string, any> = {};
for (const r of results) {
  const a = (agg[r.setup] ??= { n: 0, readability: 0, faithfulness: 0, accuracy: 0, overall: 0 });
  a.n++;
  for (const k of K) a[k] += r[k];
}
for (const [s, a] of Object.entries(agg).sort((x: any, y: any) => y[1].overall - x[1].overall))
  console.log(s.padEnd(26), K.map((k) => (a[k] / a.n).toFixed(1)).join("  "));
