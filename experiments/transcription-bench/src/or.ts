// Shared OpenRouter helpers with cost + latency tracking.
export const KEY = process.env.OPENROUTER_API_KEY!;
export type Usage = {
  cost: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  seconds?: number;
};

export async function transcribe(
  audio: Buffer,
  opts: { model?: string; prompt?: string; extra?: any; format?: string } = {},
) {
  const t0 = performance.now();
  const body: any = {
    model: opts.model ?? "microsoft/mai-transcribe-2.5",
    input_audio: { data: audio.toString("base64"), format: opts.format ?? "mp3" },
    response_format: "verbose_json",
    timestamp_granularities: ["segment"],
    diarize: true,
    ...(opts.prompt ? { prompt: opts.prompt } : {}),
    provider: {
      options: {
        azure: {
          diarization: { enabled: true },
          enhancedMode: { modelOptions: { transcribeStyle: "verbatim" } },
        },
      },
    },
    ...(opts.extra ?? {}),
  };
  const res = await fetch("https://openrouter.ai/api/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`transcribe ${res.status}: ${text.slice(0, 800)}`);
  const out = JSON.parse(text);
  return { out, ms: performance.now() - t0 };
}

export async function chat(model: string, messages: any[], opts: any = {}) {
  const t0 = performance.now();
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages, usage: { include: true }, ...opts }),
    });
    const text = await res.text();
    if (!res.ok) {
      if (attempt < 3 && (res.status >= 500 || res.status === 429)) {
        await Bun.sleep(2000 * (attempt + 1));
        continue;
      }
      throw new Error(`chat ${model} ${res.status}: ${text.slice(0, 800)}`);
    }
    const j = JSON.parse(text);
    if (j.error) {
      if (attempt < 3) {
        await Bun.sleep(2000);
        continue;
      }
      throw new Error(JSON.stringify(j.error));
    }
    const content = j.choices?.[0]?.message?.content ?? "";
    return {
      content,
      usage: j.usage as Usage & any,
      ms: performance.now() - t0,
      finish: j.choices?.[0]?.finish_reason,
      raw: j,
    };
  }
  throw new Error("unreachable");
}
