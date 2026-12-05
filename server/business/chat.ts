/**
 * Streaming chat: relays Gemini's server-sent events so the first words appear in about a second
 * instead of after the whole answer is generated. Text only; no tools, so it cannot change anything.
 */

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

export function buildChatPrompt(message: string, history: ChatTurn[], agentName: string): string {
  const past = history
    .slice(-12)
    .map((m) => `${m.role === 'assistant' ? 'Assistant' : 'Owner'}: ${String(m.content).slice(0, 2000)}`)
    .join('\n');
  return [
    `You are ${agentName}, the owner's assistant inside the private PALASH AI command center for a small business.`,
    'Reply directly and briefly, in the language and script the owner uses (Bengali when they write Bengali).',
    'Do not claim external actions, code changes, deployments, messages sent or database writes unless they were actually executed by a connected tool. You have no tools in this chat.',
    past ? `Conversation so far:\n${past}` : '',
    `Owner: ${message}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function chatModels(env: Record<string, string | undefined>): string[] {
  return [...new Set([env.GEMINI_MODEL?.trim(), 'gemini-3.7-flash', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'].filter(Boolean) as string[])];
}

/** Opens the first Gemini model that accepts the request; returns its SSE body or an error. */
export async function openGeminiStream(
  prompt: string,
  env: Record<string, string | undefined>,
  doFetch: typeof fetch,
): Promise<{ ok: true; body: ReadableStream<Uint8Array>; model: string } | { ok: false; error: string; status: number }> {
  const key = env.GEMINI_API_KEY?.trim();
  if (!key) return { ok: false, error: 'GEMINI_API_KEY is not configured', status: 503 };
  let lastError = 'No AI response';
  for (const model of chatModels(env)) {
    for (const fast of [true, false]) {
      try {
        const response = await doFetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
            body: JSON.stringify({
              contents: [{ role: 'user', parts: [{ text: prompt }] }],
              ...(fast ? { generationConfig: { thinkingConfig: { thinkingBudget: 0 } } } : {}),
            }),
            signal: AbortSignal.timeout(15000),
          },
        );
        if (response.ok && response.body) return { ok: true, body: response.body, model };
        const data: any = await response.json().catch(() => ({}));
        lastError = String(data?.error?.message || `Gemini request failed (${response.status})`).slice(0, 200);
        if (response.status === 401 || response.status === 403) return { ok: false, error: lastError, status: 502 };
        if (response.status !== 400) break; // 400 may mean "thinking setting unsupported": retry once without it
      } catch (error) {
        lastError = (error as Error)?.name === 'TimeoutError' ? 'Gemini did not answer in time' : String((error as Error)?.message || error).slice(0, 200);
        break;
      }
    }
  }
  return { ok: false, error: lastError, status: 502 };
}

/** Converts Gemini SSE into our own compact SSE: `data: {"t":"..."}` chunks, then `data: [DONE]`. */
export function relayGeminiStream(source: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';
  const emit = (controller: ReadableStreamDefaultController<Uint8Array>, line: string) => {
    if (!line.startsWith('data:')) return;
    const raw = line.slice(5).trim();
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw);
      const text = (parsed?.candidates?.[0]?.content?.parts ?? []).map((p: any) => p?.text ?? '').join('');
      if (text) controller.enqueue(encoder.encode(`data: ${JSON.stringify({ t: text })}\n\n`));
    } catch {
      // Ignore a malformed keep-alive chunk.
    }
  };
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const reader = source.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const line of lines) emit(controller, line.trim());
        }
        if (buffer.trim()) emit(controller, buffer.trim());
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      } catch {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: 'The AI stream was interrupted' })}\n\n`));
      } finally {
        controller.close();
      }
    },
  });
}
