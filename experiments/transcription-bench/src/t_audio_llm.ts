import { chat } from "./or";
const [model, file, style] = process.argv.slice(2);
const audio = Buffer.from(await Bun.file(file).arrayBuffer()).toString("base64");
const ctx = `Episode: "Austin, Katja, and David: on AI safety comms, movement-building, affordances". Speakers: Austin Chen (host, runs Manifund and Mox), Katja Grace (AI Impacts), David (joins partway).`;
const instr =
  style === "clean"
    ? `Transcribe this podcast audio into a clean, readable transcript. Remove filler words and false starts, fix grammar lightly, but keep each speaker's meaning and wording. Format: one paragraph per speaker turn, prefixed with [mm:ss] Name:`
    : `Transcribe this podcast audio verbatim. Format: one line per speaker turn, prefixed with [mm:ss] Name:`;
const r = await chat(
  model,
  [
    {
      role: "user",
      content: [
        { type: "text", text: `${ctx}\n\n${instr}` },
        { type: "input_audio", input_audio: { data: audio, format: "mp3" } },
      ],
    },
  ],
  { reasoning: { effort: "low" } },
);
console.log(
  model,
  style,
  "ms",
  Math.round(r.ms),
  "cost",
  r.usage?.cost,
  "in",
  r.usage?.prompt_tokens,
  "out",
  r.usage?.completion_tokens,
  r.finish,
);
console.log(r.content.slice(0, 1500));
