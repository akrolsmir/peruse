// Audio-native pipeline: Gemini Flash listens to audio chunks directly and writes the clean transcript,
// using speaker names + glossary from a text prepass (taken from an earlier run's ctx).
import { chat } from "./or";
import { $ } from "bun";
const [model, file, ctxPath, outPath, chunkSecArg] = process.argv.slice(2);
const ctx = JSON.parse(await Bun.file(ctxPath).text()).ctx;
const names = [...new Set(Object.values(ctx.speakers))];
const dur = Number(
  (await $`ffprobe -v error -show_entries format=duration -of csv=p=0 ${file}`.text()).trim(),
);
const len = Number(chunkSecArg ?? 600);
const n = Math.ceil(dur / len);
let cost = 0;
const calls: any[] = [];
const t0 = performance.now();
const parts = await Promise.all(
  Array.from({ length: n }, async (_, i) => {
    const p = `/tmp/achunk_${i}.mp3`;
    await $`ffmpeg -loglevel error -y -ss ${i * len} -t ${len} -i ${file} -c copy ${p}`;
    const audio = Buffer.from(await Bun.file(p).arrayBuffer()).toString("base64");
    const prompt = `This is part ${i + 1} of ${n} of a podcast: "Austin, Katja, and David: on AI safety comms, movement-building, affordances".
Speakers: ${names.join(", ")}. Glossary of names/terms (correct spellings): ${ctx.glossary.join("; ")}

Write a clean, very readable transcript of this audio that preserves exactly what each speaker meant:
- Remove filler words, false starts, stutters and repeated words; lightly fix grammar; keep each speaker's own words, voice and hedges. Do not summarize or add content.
- Delete listener backchannels ("Yeah." "Sure." "Mm-hmm.") that interrupt another speaker's thought.
- One paragraph per speaker turn; split long turns into paragraphs of ~40-100 words.
Output: one paragraph per line, exactly like
[mm:ss] Name: paragraph text
where mm:ss is when the paragraph starts in THIS audio clip. No other text.`;
    const r = await chat(
      model,
      [
        {
          role: "user",
          content: [
            { type: "text", text: prompt },
            { type: "input_audio", input_audio: { data: audio, format: "mp3" } },
          ],
        },
      ],
      { reasoning: { effort: "low" }, max_tokens: 30000 },
    );
    cost += r.usage?.cost ?? 0;
    calls.push({
      ms: Math.round(r.ms),
      cost: r.usage?.cost,
      in: r.usage?.prompt_tokens,
      out: r.usage?.completion_tokens,
      finish: r.finish,
    });
    const paras: any[] = [];
    for (const line of r.content.split("\n")) {
      const m = line.trim().match(/^\[(\d+):(\d{2})(?::(\d{2}))?\]\s*([^:]{1,40}):\s*(.+)$/);
      if (!m) continue;
      const secs = m[3]
        ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
        : Number(m[1]) * 60 + Number(m[2]);
      paras.push({ start: i * len + secs, speaker: m[4].trim(), text: m[5].trim() });
    }
    return paras;
  }),
);
const paragraphs = parts.flat();
const ms = performance.now() - t0;
console.log(
  JSON.stringify({
    model,
    ms: Math.round(ms),
    cost: +cost.toFixed(4),
    paragraphs: paragraphs.length,
    words: paragraphs.reduce((a, p) => a + p.text.split(/\s+/).length, 0),
    maxCallMs: Math.max(...calls.map((c) => c.ms)),
  }),
);
await Bun.write(
  outPath,
  JSON.stringify({ setup: "audio-" + model, ms, cost, calls, ctx, paragraphs }, null, 1),
);
