# Transcription pipeline benchmark (Dec 2026)

**Question:** with MAI-Transcribe 2.5 and cheap flash LLMs, can the pipeline be much faster and cheaper while being *more* readable and still faithful?

**Answer:** yes. Use one un-chunked MAI-2.5 call, a cheap context pass, then parallel 4-minute edit chunks. That takes an hour of audio to a finished transcript in about 30 to 45 seconds. A cheap editor costs about **$0.13 per hour**; Sonnet 5.5 costs about **$0.58 per hour** and reads best. Both beat what's in prod now by a wide margin. DeepSeek V4.1 Flash was the cheapest model, but it was not good enough as the editor.

## Setup

- **Episodes:** "Austin, Katja, and David" (64 min, 3 speakers, many proper nouns) is the main one. "Austin and John Church" (47 min, 2 speakers plus a kid) is a second check.
- **Quality:** a blind LLM judge (Opus 5.5, GPT-6.2 Sol and Gemini 4 Carbon). Each judge sees 8 excerpts of about 3 minutes (6 for the second episode). Each excerpt shows the raw verbatim ASR next to all the candidates, shuffled and anonymized. The judges scored readability, faithfulness, accuracy (names, terms, speakers) and overall, from 1 to 10. Three judges from three vendors limit self-preference. I also read the outputs side by side.
- **Cost:** OpenRouter's `usage.cost` for each call. **Time:** wall clock from the sandbox.
- **"prod":** the transcript stored for the episode today (MAI-2 plus the current Sonnet 4.6 prompt). Note that it is confounded: it is MAI-2, not 2.5.

## Results: main episode (64 min)

Each score is the mean over 24 to 48 judgments (8 excerpts, 3 judges, 1 or 2 rounds). Cost and time cover post-processing only. Add **$0.108 and 16s** for MAI-2.5 ASR to every row.

| Editor setup | Overall | Readable | Faithful | Accurate | Post-proc cost | Transcript ready |
|---|---|---|---|---|---|---|
| Opus 5.5, 4-min chunks + context | **7.8** | 7.4 | 8.7 | 8.1 | $0.84 | ~42s |
| **GPT-6 Luna, 4-min chunks + lite context** ("luna-fast") | **7.6** | 8.6 | 7.8 | 7.3 | **$0.018** | **~15s** |
| Sonnet 5.5, 4-min chunks + context | **7.6** | 7.7 | 8.1 | 7.8 | $0.47 | ~35s* |
| DeepSeek V4.1 Flash, reasoning=low | 7.0 | 7.0 | 8.0 | 7.4 | $0.058 | ~60s+ |
| Haiku 5.5 | 6.6 | 6.5 | 7.5 | 7.0 | $0.051 | ~30s |
| Sonnet 4.6, new prompt, no context | 5.6 | 7.5 | 7.1 | 4.7 | $0.46 | ~60s |
| DeepSeek V4.1 Flash, no reasoning ("ds-fast") | 5.5 | 5.0 | 8.0 | 5.4 | $0.016 | ~13s |
| **prod today** (MAI-2 + Sonnet 4.6, old prompt) | 4.7 | 7.3 | 4.7 | 4.5 | ~$0.46 (est.) | minutes (batches of 4) |
| Gemini 3.8 Flash listening to the audio directly | 4.3 | 5.8 | 4.7 | 4.2 | $0.145 (includes ASR) | ~27s |

\*Sonnet edit chunks took about 30s each. With the lite context pass this is about 35s; the run above used the slower full context pass.

**Second episode (47 min, 2 speakers):** Sonnet 5.5 scored **8.3**, Luna-fast 7.3, Haiku 6.8, DeepSeek-fast 4.8 and prod **3.9**.

## What I learned

1. **Don't chunk ASR any more.** MAI-2.5 transcribes the whole 64-minute file in one call in **16s for $0.108** ($0.10 per audio hour). Splitting it into 8 parallel chunks gets that to 6s, but speaker IDs then differ in every chunk, which isn't worth 10 seconds. The file has to be inlined (~37MB cap), so at 48 kbps mono that covers about 1.7 hours. Longer episodes need re-encoding (e.g. 32 kbps mono covers 2.5 hours or more).
2. **Do chunk the editing.** Sending the whole transcript to one call works and is cheap ($0.013 with DeepSeek), but it takes 50 to 80s because output tokens are serial, and it read worse (6.2). Running 4-minute chunks all at once, instead of in batches of 4, puts the edit step at the speed of the slowest single chunk (about 5 to 10s with flash models).
3. **The context pass ("hints") is the cheap lever that works.** A flash model reads the *whole* raw transcript once (29k tokens in, about $0.003) and returns a speaker map plus a glossary of names and terms, including "misheard -> correct" pairs. Examples it found: Zvi Maschowitz → Zvi Mowshowitz, Micro Revolution → Marginal Revolution, Case letter → CAIS letter, Katya → Katja. Each edit chunk gets that context. It lifted DeepSeek from 5.6 to 7.0 in round 1, and it maps SPEAKER_xx to names for free. Keep this "lite" pass (names and glossary only, about 5s) on the critical path, and generate the summary and chapters in parallel with the edits.
4. **MAI phrase lists help:** `provider.options.azure.phraseList.phrases` fixed "Katya" → "Katja" at the source. The OpenAI-style `prompt` field is silently ignored. One downside: that run also produced 4 tiny spurious speakers (about 11s of audio in total), which the context pass mapped back to real names.
5. **Deterministic pre-tidying is free and helps.** Code drops backchannels ("Yeah." "Sure.") inside another speaker's turn and merges consecutive same-speaker segments (760 → 301 segments). Without it, every model kept turns choppy.
6. **DeepSeek V4.1 Flash is not good enough as the editor.** It is very cheap, fast and faithful, but with reasoning off it barely edits (readability about 5). With reasoning on it gets to 7.0 but slows to 60 to 95s. It *is* good for the context pass.
7. **GPT-6 Luna is the value pick, but it over-tightens.** Judges loved how it reads (8.6), but it sometimes drops a short line or hedge. In one case it dropped John's "I agree this is a lot more interesting, or maybe…" so the next line made less sense. Once it swapped "CG" for "LTFF". Sonnet and Opus don't do this.
8. **A bigger editor buys faithfulness, not readability.** Opus 5.5 and Sonnet 5.5 are about 25 to 45 times the price of Luna for about the same overall score on episode 1, and +1.0 on episode 2. They are the only ones that consistently made context-dependent fixes (e.g. "Case" → "CAIS") and kept every exchange.
9. **A tighter "v2" prompt made things worse.** It added more rules, an example, and "don't substitute names unless the glossary says so", and the result was more literal output and lower accuracy. The original rules plus context were better.
10. **Audio-native LLM transcription isn't there yet for this use.** Gemini 3.8 Flash listening to 10-minute audio chunks gave fluent but unfaithful text (4.3). Gemini 3.5 Flash Lite didn't hold up (1.8). Xiaomi MiMo and Qwen omni-flash hung on 5-minute clips. Use a dedicated ASR model plus a text LLM.
11. **Web-grounded glossary:** adding OpenRouter's web plugin to the context pass cost +$0.007 and +10s, and it didn't measurably help. Watch out: both with and without web search, the model *guessed* David's surname, inconsistently (Manheim vs Krueger). Speaker names should come from the episode metadata, or first names only, unless one is actually stated.

## Recommendation

Two tiers, both using the same skeleton:

```
MAI-2.5 (1 call, phrase list from title/description/show) ── 16s, $0.108
  └─ tidy segments in code (drop backchannels, merge turns)
      └─ lite context pass: DeepSeek V4.1 Flash, no reasoning ── ~5s, ~$0.003
          ├─ edit all 4-min chunks in parallel ──────────────── ~10s (Luna) / ~30s (Sonnet)
          └─ summary + chapters (in parallel) ──────────────── ~20s
```

- **Default / free tier:** Luna editor. **About $0.13 per hour, about 30s end to end.** ASR is about 85% of the cost now, so getting under $0.10 per hour means a cheaper ASR, not a cheaper editor.
- **"Worth reading" tier:** Sonnet 5.5 editor. **About $0.58 per hour, about 50s.** That's about what prod costs today, with much better output and a fraction of the latency.
- A Sonnet "final polish" pass over a flash draft would cost about the same as having Sonnet do the edit directly, so I don't recommend it.

## Ideas not yet tried

- A cheap "verify" pass: a flash model diffs the edited text against the raw and flags dropped sentences, then reinserts them. This targets Luna's one weakness.
- Feed the show's past episode glossaries (names, recurring guests) into the MAI phrase list and the context pass.
- Use MAI-2.5's word timestamps for more accurate paragraph start times.

## Reproduce

```
cd experiments/transcription-bench   # needs OPENROUTER_API_KEY
bun src/asr_mai.ts <audio> out/asr.json single "Name One|Name Two|Jargon"
bun src/edit.ts luna-fast out/asr.json out/e_luna-fast.json      # see the switch in edit.ts for setups
EDITOR=anthropic/claude-sonnet-5.5 bun src/edit.ts fast out/asr.json out/e_sonnet.json
bun src/judge.ts anthropic/claude-opus-5.5 out/judge.json out/e_*.json
```

`results/katja/` has the edited transcripts of the main episode for side-by-side reading, and `results/judges/` has every judge score and note.
