// Post-processing (editing) pipelines over a raw ASR transcript.
// Usage: bun src/edit.ts <setup> <asr.json> <out.json>
import { chat } from "./or";

const [setup, asrPath, outPath] = process.argv.slice(2);
const asr = JSON.parse(await Bun.file(asrPath).text());
type Seg = { start: number; end: number; text: string; speaker?: string };
// Deterministic cleanup: drop listener backchannels sandwiched inside another speaker's turn,
// then merge consecutive same-speaker segments. Cheap, and stops the LLM from echoing fragments.
const BACKCHANNEL =
  /^(yeah|yes|yep|sure|okay|ok|right|mm-?hmm|mhm|uh-huh|hmm|mm|totally|exactly|cool|nice|wow|oh|got it|interesting|true|ah)([,.!?]?\s*(yeah|yes|sure|okay|right|totally|exactly))*[.!?,]*$/i;
function tidy(ss: Seg[]): Seg[] {
  const kept = ss.filter((s, i) => {
    const prev = ss[i - 1],
      next = ss[i + 1];
    return !(
      prev &&
      next &&
      prev.speaker === next.speaker &&
      s.speaker !== prev.speaker &&
      BACKCHANNEL.test(s.text.trim())
    );
  });
  const merged: Seg[] = [];
  for (const s of kept) {
    const last = merged.at(-1);
    if (
      last &&
      last.speaker === s.speaker &&
      s.start - last.end < 2 &&
      (last.text + s.text).split(/\s+/).length < 120
    ) {
      last.text += " " + s.text;
      last.end = s.end;
    } else merged.push({ ...s });
  }
  return merged;
}
const segs: Seg[] = process.env.NOTIDY ? asr.segments : tidy(asr.segments);
console.error(`segments: ${asr.segments.length} raw -> ${segs.length} tidied`);
const META = {
  title: "Austin, Katja, and David: on AI safety comms, movement-building, affordances",
  description:
    "Austin Chen sits down with Katja Grace to talk about her blog post on affordances for movement-building, joined partway by David.",
  ...(process.env.META ? JSON.parse(process.env.META) : {}),
};

const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const rawLines = (ss: typeof segs) =>
  ss.map((s) => `[${s.start.toFixed(1)}] ${s.speaker ?? "?"}: ${s.text}`).join("\n");

let totalCost = 0;
const calls: any[] = [];
async function llm(model: string, prompt: string, opts: any = {}) {
  const r = await chat(model, [{ role: "user", content: prompt }], opts);
  totalCost += r.usage?.cost ?? 0;
  calls.push({
    model,
    ms: Math.round(r.ms),
    cost: r.usage?.cost,
    in: r.usage?.prompt_tokens,
    out: r.usage?.completion_tokens,
    finish: r.finish,
  });
  return r.content as string;
}

function chunk(ss: typeof segs, seconds: number) {
  const out: (typeof segs)[] = [];
  let cur: typeof segs = [],
    t0 = ss[0].start;
  for (const s of ss) {
    // only cut at a speaker change once the chunk is long enough, so turns stay intact
    if (s.start - t0 > seconds && cur.length && s.speaker !== cur.at(-1)!.speaker) {
      out.push(cur);
      cur = [];
      t0 = s.start;
    }
    cur.push(s);
  }
  if (cur.length) out.push(cur);
  return out;
}

const RULES = `Rules:
- Remove filler words (um, uh, like, you know, I mean), false starts, stutters and repeated words, unless they carry meaning.
- Fix obvious speech-recognition errors, especially names and jargon (use the glossary).
- Lightly fix grammar so it reads well, but keep the speaker's own words, voice, hedges and opinions. Do not summarize, condense ideas, or add content.
- Delete listener backchannels ("Yeah." "Sure." "Okay." "Mm-hmm.") that land in the middle of another speaker's thought, and re-join the interrupted thought into one paragraph. Keep a short reply only when it actually answers a question.
- One paragraph per speaker turn; split long turns into paragraphs of ~40-100 words at natural topic breaks.
- Never merge different speakers into one paragraph.`;

const RULES_V2 = `Rules:
- Remove ALL verbal clutter: filler words (um, uh, like, you know, I mean, sort of, kind of when filler), stutters and doubled words ("I think we'll, I think we'll" -> "I think we'll"), abandoned false starts, "yeah, yeah", "sure, sure", trailing "but yeah" / "so yeah".
- Fix obvious speech-recognition errors, especially names and jargon, using the glossary. Never replace a name, organization, number or term with a different one unless the glossary marks it as a correction of a mishearing ("misheard -> correct"); if unsure, keep what was said.
- Lightly fix grammar so it reads like well-edited speech, but keep the speaker's own words, voice and opinions. Keep hedges that change certainty ("I think", "probably", "maybe"). Do not summarize, condense ideas, explain jargon, or add content.
- Delete listener backchannels ("Yeah." "Sure." "Okay." "Mm-hmm.") that land in the middle of another speaker's thought, and re-join the interrupted thought into one paragraph. Keep a short reply when it actually answers or reacts meaningfully.
- One paragraph per speaker turn; split long turns into paragraphs of ~40-100 words at sentence boundaries (never mid-sentence).
- Never merge different speakers into one paragraph; keep each line attributed to whoever said it.

Example:
Raw: [10.0] SPEAKER_00: So, um, I I think like the, the main thing is, uh, you know, we we just need like more people, but yeah.
Edited: [10.0] Austin: I think the main thing is we just need more people.`;

const OUTFMT = `Output format: one paragraph per line, exactly like
[123.4] Name: paragraph text
where 123.4 is the start time in seconds of the first raw segment in that paragraph. No other text, no markdown.`;

function parseLines(text: string) {
  const paras: { start: number; speaker: string; text: string }[] = [];
  for (const line of text.split("\n")) {
    const m = line.trim().match(/^\[(\d+(?:\.\d+)?)\]\s*([^:]{1,40}):\s*(.+)$/);
    if (m) paras.push({ start: Number(m[1]), speaker: m[2].trim(), text: m[3].trim() });
  }
  return paras;
}

// --- Context prepass: speaker names, glossary, summary, chapters from the whole raw transcript ---
async function prepass(model: string, web = false, lite = false, extraOpts: any = {}) {
  const prompt = `You are preparing to edit a raw, machine-generated podcast transcript. Read all of it first.

Title: ${META.title}
Description: ${META.description}

Return JSON with:
- "speakers": object mapping each raw label (SPEAKER_00 etc.) to the person's real name (first name or full name as used in the episode). Use the labels' content, introductions and how people address each other. Labels with almost no speech can map to the most likely real speaker.
- "glossary": array (at most ~60 items) of proper nouns, organizations, products, technical terms and jargon that appear (or that the ASR likely misheard), each as the correct spelling, e.g. "PauseAI", "Katja Grace". Include likely corrections of misheard words as "misheard -> correct".
${
  lite
    ? ""
    : `- "summary": 1-2 short punchy paragraphs summarizing the episode.
- "chapters": array of {"title", "start"} where start is seconds; a new chapter every ~3-8 minutes when the topic shifts. Catchy sentence-case titles, no AI slop.`
}
${web ? "\nSearch the web as needed to confirm the spelling of names, organizations and projects mentioned.\n" : ""}
Raw transcript:
${rawLines(segs)}`;
  const opts: any = {
    response_format: { type: "json_object" },
    reasoning: { effort: "low" },
    ...extraOpts,
  };
  if (web) opts.plugins = [{ id: "web", max_results: 5 }];
  const txt = await llm(model, prompt, opts);
  return JSON.parse(txt.replace(/^```(json)?|```$/g, ""));
}

async function editChunks(model: string, ctx: any, seconds: number, opts: any = {}) {
  const chunks = chunk(segs, seconds);
  const ctxText = ctx
    ? `Speakers (raw label -> name): ${JSON.stringify(ctx.speakers)}\nGlossary: ${ctx.glossary.join("; ")}${ctx.summary ? `\nEpisode summary: ${ctx.summary}` : ""}\n`
    : `Keep the raw speaker labels (SPEAKER_00 etc.) as the names.\n`;
  const results = await Promise.all(
    chunks.map(async (c, i) => {
      const prev = i > 0 ? chunks[i - 1].slice(-4) : [];
      const prompt = `You are an expert transcript editor turning a raw podcast transcript into a very readable one that preserves exactly what each speaker meant.

Title: ${META.title}
${ctxText}
${process.env.PROMPT === "v2" ? RULES_V2 : RULES}

${OUTFMT}
${prev.length ? `\nFor context only (already edited, do not output):\n${rawLines(prev)}\n` : ""}
Raw transcript chunk to edit:
${rawLines(c)}`;
      return parseLines(await llm(model, prompt, opts));
    }),
  );
  return results.flat();
}

async function editWhole(model: string, ctx: any, opts: any = {}) {
  const prompt = `You are an expert transcript editor turning a raw podcast transcript into a very readable one that preserves exactly what each speaker meant. Edit the ENTIRE transcript, start to finish; do not stop early or skip anything.

Title: ${META.title}
Speakers (raw label -> name): ${JSON.stringify(ctx.speakers)}
Glossary: ${ctx.glossary.join("; ")}

${RULES}

${OUTFMT}

Raw transcript:
${rawLines(segs)}`;
  return parseLines(await llm(model, prompt, { max_tokens: 64000, ...opts }));
}

let setupLabel = setup;
const t0 = performance.now();
let paragraphs: any[] = [],
  ctx: any = null;
const DS = "deepseek/deepseek-v4.1-flash-1017";
const noThink = { reasoning: { effort: "none" } };
switch (setup) {
  case "sonnet46-legacy": // approximates current prod: Sonnet 4.6, 4-min chunks, no prepass, batches of 4 -> here fully parallel
    paragraphs = await editChunks("anthropic/claude-sonnet-4.6", null, 240);
    ctx = await prepass("anthropic/claude-sonnet-4.6");
    break;
  case "ds-chunk-noctx":
    paragraphs = await editChunks(DS, null, 240, noThink);
    break;
  case "ds-ctx-chunk":
    ctx = await prepass(DS);
    paragraphs = await editChunks(DS, ctx, 240, noThink);
    break;
  case "ds-ctxweb-chunk":
    ctx = await prepass(DS, true);
    paragraphs = await editChunks(DS, ctx, 240, noThink);
    break;
  case "ds-ctx-whole":
    ctx = await prepass(DS);
    paragraphs = await editWhole(DS, ctx, noThink);
    break;
  case "haiku55-ctx-chunk":
    ctx = await prepass(DS);
    paragraphs = await editChunks("anthropic/claude-haiku-5.5", ctx, 240);
    break;
  case "luna-ctx-chunk":
    ctx = await prepass(DS);
    paragraphs = await editChunks("openai/gpt-6-luna", ctx, 240, {
      reasoning: { effort: "minimal" },
    });
    break;
  case "sonnet55-ctx-chunk":
    ctx = await prepass(DS);
    paragraphs = await editChunks("anthropic/claude-sonnet-5.5", ctx, 240);
    break;
  case "opus55-ctx-chunk":
    ctx = await prepass(DS);
    paragraphs = await editChunks("anthropic/claude-opus-5.5", ctx, 240);
    break;
  case "ds-think-ctx-chunk": // editor with low reasoning
    ctx = await prepass(DS);
    paragraphs = await editChunks(DS, ctx, 240, { reasoning: { effort: "low" } });
    break;
  case "ds-ctx-chunk10": // 10-minute chunks
    ctx = await prepass(DS);
    paragraphs = await editChunks(DS, ctx, 600, noThink);
    break;
  case "sonnetctx-ds-chunk": // smart model only for the context pass, flash for the bulk editing
    ctx = await prepass("anthropic/claude-sonnet-5.5");
    paragraphs = await editChunks(DS, ctx, 240, noThink);
    break;
  case "ds-fast": {
    // latency-optimized: lite prepass (names+glossary), then edits || summary/chapters
    const lite = await prepass(DS, false, true, { reasoning: { effort: "none" } });
    const [paras, full] = await Promise.all([editChunks(DS, lite, 240, noThink), prepass(DS)]);
    paragraphs = paras;
    ctx = { ...full, speakers: lite.speakers, glossary: lite.glossary };
    break;
  }
  case "luna-fast": {
    const lite = await prepass(DS, false, true, { reasoning: { effort: "none" } });
    const [paras, full] = await Promise.all([
      editChunks("openai/gpt-6-luna", lite, 240, { reasoning: { effort: "minimal" } }),
      prepass(DS),
    ]);
    paragraphs = paras;
    ctx = { ...full, speakers: lite.speakers, glossary: lite.glossary };
    break;
  }
  case "fast": {
    // generic latency-optimized pipeline: EDITOR env picks the model, EDOPTS its options
    const lite = await prepass(DS, false, true, { reasoning: { effort: "none" } });
    const [paras, full] = await Promise.all([
      editChunks(process.env.EDITOR!, lite, 240, JSON.parse(process.env.EDOPTS ?? "{}")),
      prepass(DS),
    ]);
    paragraphs = paras;
    ctx = { ...full, speakers: lite.speakers, glossary: lite.glossary };
    break;
  }
  default:
    throw new Error("unknown setup " + setup);
}
const ms = performance.now() - t0;
if (process.env.LABEL) setupLabel = process.env.LABEL;
const words = paragraphs.reduce((n, p) => n + p.text.split(/\s+/).length, 0);
const rawWords = segs.reduce((n, s) => n + s.text.split(/\s+/).length, 0);
const lastStart = paragraphs.at(-1)?.start;
console.log(
  JSON.stringify({
    setup: setupLabel,
    ms: Math.round(ms),
    cost: +totalCost.toFixed(4),
    paragraphs: paragraphs.length,
    words,
    wordRatio: +(words / rawWords).toFixed(2),
    lastStart,
    calls: calls.length,
    maxCallMs: Math.max(...calls.map((c) => c.ms)),
  }),
);
await Bun.write(
  outPath,
  JSON.stringify({ setup: setupLabel, ms, cost: totalCost, calls, ctx, paragraphs }, null, 1),
);
