// Full-episode MAI-2.5: single request vs N parallel chunks; optional phrase list.
import { transcribe } from "./or";
import { $ } from "bun";
const [file, outPath, mode, phrasesArg] = process.argv.slice(2);
const phrases = phrasesArg ? phrasesArg.split("|") : undefined;
const azure: any = {
  diarization: { enabled: true },
  enhancedMode: { modelOptions: { transcribeStyle: "verbatim" } },
  ...(phrases ? { phraseList: { phrases } } : {}),
};
const toSegs = (out: any, offset = 0) =>
  (out.segments ?? []).map((s: any) => ({
    start: s.start + offset,
    end: s.end + offset,
    text: s.text.trim(),
    speaker: s.speaker !== undefined ? `SPEAKER_${String(s.speaker).padStart(2, "0")}` : undefined,
  }));
const t0 = performance.now();
let segs: any[] = [],
  cost = 0;
if (mode === "single") {
  const { out } = await transcribe(Buffer.from(await Bun.file(file).arrayBuffer()), {
    extra: { provider: { options: { azure } } },
  });
  segs = toSegs(out);
  cost = out.usage?.cost ?? 0;
} else {
  const n = Number(mode); // chunks
  const dur = Number(
    (await $`ffprobe -v error -show_entries format=duration -of csv=p=0 ${file}`.text()).trim(),
  );
  const len = Math.ceil(dur / n);
  const parts = await Promise.all(
    Array.from({ length: n }, async (_, i) => {
      const p = `/tmp/chunk_${i}.mp3`;
      await $`ffmpeg -loglevel error -y -ss ${i * len} -t ${len} -i ${file} -c copy ${p}`;
      const { out } = await transcribe(Buffer.from(await Bun.file(p).arrayBuffer()), {
        extra: { provider: { options: { azure } } },
      });
      return { segs: toSegs(out, i * len), cost: out.usage?.cost ?? 0 };
    }),
  );
  // NB: speaker ids are NOT consistent across chunks; that's a real downside of chunking
  for (const [i, p] of parts.entries()) {
    segs.push(
      ...p.segs.map((s: any) => ({ ...s, speaker: s.speaker ? `C${i}_${s.speaker}` : undefined })),
    );
    cost += p.cost;
  }
}
const ms = performance.now() - t0;
console.log(
  JSON.stringify({
    mode,
    ms: Math.round(ms),
    cost,
    segs: segs.length,
    speakers: [...new Set(segs.map((s) => s.speaker))],
  }),
);
await Bun.write(outPath, JSON.stringify({ meta: { mode, ms, cost, phrases }, segments: segs }));
