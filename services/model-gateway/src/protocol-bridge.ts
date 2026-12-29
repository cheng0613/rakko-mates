import type { ReasoningEffort } from '@rakko/contracts';

export type ModelProtocol = 'openai-chat' | 'anthropic-messages' | 'gemini-native';

export interface CanonicalToolCall {
  id: string;
  name: string;
  argumentsJson: string;
}

export interface CanonicalMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  thinking?: string;
  thinkingSignature?: string;
  toolCalls?: CanonicalToolCall[];
  toolCallId?: string;
}

export interface CanonicalUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface CanonicalLlmRequest {
  model: string;
  system?: string;
  messages: CanonicalMessage[];
  maxTokens?: number;
  temperature?: number;
  reasoningEffort?: ReasoningEffort;
  stream?: boolean;
}

export interface CanonicalLlmResponse {
  id: string;
  model: string;
  text: string;
  thinking?: string;
  thinkingSignature?: string;
  toolCalls: CanonicalToolCall[];
  usage: CanonicalUsage;
  stopReason: 'stop' | 'tool_calls' | 'max_tokens';
}

export type CanonicalStreamChunk =
  | { kind: 'thinking_delta'; text: string; signature?: string }
  | { kind: 'text_delta'; text: string }
  | { kind: 'tool_call'; toolCall: CanonicalToolCall }
  | { kind: 'usage'; usage: CanonicalUsage }
  | { kind: 'done'; stopReason: CanonicalLlmResponse['stopReason'] };

/** Convert canonical request into target upstream wire format (RT-04). */
export function encodeUpstreamRequest(protocol: ModelProtocol, req: CanonicalLlmRequest): Record<string, unknown> {
  if (protocol === 'openai-chat') {
    const messages: Array<Record<string, unknown>> = [];
    if (req.system) messages.push({ role: 'system', content: req.system });
    for (const m of req.messages) {
      if (m.role === 'tool') {
        messages.push({ role: 'tool', tool_call_id: m.toolCallId ?? 'call_0', content: m.content });
      } else {
        const entry: Record<string, unknown> = { role: m.role, content: m.content };
        if (m.toolCalls?.length) {
          entry.tool_calls = m.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: tc.argumentsJson },
          }));
        }
        messages.push(entry);
      }
    }
    const mappedEffort = req.reasoningEffort === 'xhigh' ? 'high' : req.reasoningEffort;
    return {
      model: req.model,
      messages,
      ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(mappedEffort ? { reasoning_effort: mappedEffort } : {}),
      ...(req.stream ? { stream: true, stream_options: { include_usage: true } } : {}),
    };
  }

  if (protocol === 'anthropic-messages') {
    const messages = req.messages.map((m) => {
      if (m.role === 'tool') {
        return {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: m.toolCallId ?? 'call_0', content: m.content }],
        };
      }
      const blocks: Array<Record<string, unknown>> = [];
      if (m.thinking) {
        blocks.push({
          type: 'thinking',
          thinking: m.thinking,
          ...(m.thinkingSignature ? { signature: m.thinkingSignature } : {}),
        });
      }
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const tc of m.toolCalls ?? []) {
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: JSON.parse(tc.argumentsJson || '{}') });
      }
      return { role: m.role, content: blocks.length === 1 && blocks[0]?.type === 'text' ? m.content : blocks };
    });
    return {
      model: req.model,
      ...(req.system ? { system: req.system } : {}),
      max_tokens: req.maxTokens ?? 4096,
      messages,
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.stream ? { stream: true } : {}),
    };
  }

  // gemini-native
  const contents = req.messages.map((m) => {
    const parts: Array<Record<string, unknown>> = [];
    if (m.content) parts.push({ text: m.content });
    for (const tc of m.toolCalls ?? []) {
      parts.push({ functionCall: { name: tc.name, args: JSON.parse(tc.argumentsJson || '{}') } });
    }
    return { role: m.role === 'assistant' ? 'model' : 'user', parts };
  });
  return {
    ...(req.system ? { systemInstruction: { parts: [{ text: req.system }] } } : {}),
    contents,
    generationConfig: {
      ...(req.maxTokens !== undefined ? { maxOutputTokens: req.maxTokens } : {}),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    },
  };
}

/** Decode any protocol SSE JSON payload into canonical stream chunks (RT-04). */
export function decodeSseChunk(protocol: ModelProtocol, data: Record<string, unknown>): CanonicalStreamChunk[] {
  const chunks: CanonicalStreamChunk[] = [];

  if (protocol === 'openai-chat') {
    const choices = (data.choices as Array<Record<string, unknown>> | undefined) ?? [];
    const delta = choices[0]?.delta as Record<string, unknown> | undefined;
    if (typeof delta?.reasoning_content === 'string' && delta.reasoning_content) {
      chunks.push({ kind: 'thinking_delta', text: delta.reasoning_content });
    }
    if (typeof delta?.content === 'string' && delta.content) {
      chunks.push({ kind: 'text_delta', text: delta.content });
    }
    const toolCalls = delta?.tool_calls as Array<Record<string, unknown>> | undefined;
    for (const tc of toolCalls ?? []) {
      const fn = tc.function as Record<string, unknown> | undefined;
      if (fn?.name) {
        chunks.push({
          kind: 'tool_call',
          toolCall: {
            id: String(tc.id ?? 'call_openai_0'),
            name: String(fn.name),
            argumentsJson: String(fn.arguments ?? '{}'),
          },
        });
      }
    }
    const usage = data.usage as Record<string, unknown> | undefined;
    if (usage) {
      const promptDetails = usage.prompt_tokens_details as Record<string, unknown> | undefined;
      chunks.push({
        kind: 'usage',
        usage: {
          inputTokens: Number(usage.prompt_tokens ?? 0),
          outputTokens: Number(usage.completion_tokens ?? 0),
          cacheReadTokens: Number(promptDetails?.cached_tokens ?? 0),
          cacheWriteTokens: 0,
        },
      });
    }
    const finish = choices[0]?.finish_reason;
    if (finish === 'stop' || finish === 'tool_calls' || finish === 'length') {
      chunks.push({ kind: 'done', stopReason: finish === 'length' ? 'max_tokens' : finish });
    }
    return chunks;
  }

  if (protocol === 'anthropic-messages') {
    const type = data.type;
    if (type === 'content_block_delta') {
      const delta = data.delta as Record<string, unknown> | undefined;
      if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        chunks.push({ kind: 'thinking_delta', text: delta.thinking });
      } else if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
        chunks.push({ kind: 'text_delta', text: delta.text });
      }
    } else if (type === 'content_block_start') {
      const block = data.content_block as Record<string, unknown> | undefined;
      if (block?.type === 'tool_use') {
        chunks.push({
          kind: 'tool_call',
          toolCall: {
            id: String(block.id ?? 'call_anthropic_0'),
            name: String(block.name ?? ''),
            argumentsJson: JSON.stringify(block.input ?? {}),
          },
        });
      }
    } else if (type === 'message_delta' || type === 'message_start') {
      const usage = (data.usage ?? (data.message as Record<string, unknown> | undefined)?.usage) as
        | Record<string, unknown>
        | undefined;
      if (usage) {
        chunks.push({
          kind: 'usage',
          usage: {
            inputTokens: Number(usage.input_tokens ?? 0),
            outputTokens: Number(usage.output_tokens ?? 0),
            cacheReadTokens: Number(usage.cache_read_input_tokens ?? 0),
            cacheWriteTokens: Number(usage.cache_creation_input_tokens ?? 0),
          },
        });
      }
      const stopReason = (data.delta as Record<string, unknown> | undefined)?.stop_reason;
      if (stopReason) {
        chunks.push({
          kind: 'done',
          stopReason:
            stopReason === 'tool_use' ? 'tool_calls' : stopReason === 'max_tokens' ? 'max_tokens' : 'stop',
        });
      }
    }
    return chunks;
  }

  // gemini-native
  const candidates = (data.candidates as Array<Record<string, unknown>> | undefined) ?? [];
  const parts = ((candidates[0]?.content as Record<string, unknown> | undefined)?.parts ?? []) as Array<
    Record<string, unknown>
  >;
  let syntheticIdx = 0;
  for (const part of parts) {
    if (part.thought === true && typeof part.text === 'string') {
      chunks.push({ kind: 'thinking_delta', text: part.text });
    } else if (typeof part.text === 'string') {
      chunks.push({ kind: 'text_delta', text: part.text });
    } else if (part.functionCall && typeof part.functionCall === 'object') {
      const fc = part.functionCall as Record<string, unknown>;
      chunks.push({
        kind: 'tool_call',
        toolCall: {
          id: `call_gemini_${syntheticIdx++}`,
          name: String(fc.name ?? ''),
          argumentsJson: JSON.stringify(fc.args ?? {}),
        },
      });
    }
  }
  const meta = data.usageMetadata as Record<string, unknown> | undefined;
  if (meta) {
    chunks.push({
      kind: 'usage',
      usage: {
        inputTokens: Number(meta.promptTokenCount ?? 0),
        outputTokens: Number(meta.candidatesTokenCount ?? 0),
        cacheReadTokens: Number(meta.cachedContentTokenCount ?? 0),
        cacheWriteTokens: 0,
      },
    });
  }
  const finishReason = candidates[0]?.finishReason;
  if (finishReason === 'STOP' || finishReason === 'MAX_TOKENS') {
    chunks.push({ kind: 'done', stopReason: finishReason === 'MAX_TOKENS' ? 'max_tokens' : 'stop' });
  }
  return chunks;
}

export function encodeClientResponse(protocol: ModelProtocol, resp: CanonicalLlmResponse): Record<string, unknown> {
  if (protocol === 'openai-chat') {
    return {
      id: resp.id,
      object: 'chat.completion',
      model: resp.model,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: resp.text,
            ...(resp.thinking ? { reasoning_content: resp.thinking } : {}),
            ...(resp.toolCalls.length > 0
              ? {
                  tool_calls: resp.toolCalls.map((tc) => ({
                    id: tc.id,
                    type: 'function',
                    function: { name: tc.name, arguments: tc.argumentsJson },
                  })),
                }
              : {}),
          },
          finish_reason: resp.stopReason === 'max_tokens' ? 'length' : resp.stopReason,
        },
      ],
      usage: {
        prompt_tokens: resp.usage.inputTokens,
        completion_tokens: resp.usage.outputTokens,
        total_tokens: resp.usage.inputTokens + resp.usage.outputTokens,
        prompt_tokens_details: { cached_tokens: resp.usage.cacheReadTokens },
      },
    };
  }

  if (protocol === 'anthropic-messages') {
    const content: Array<Record<string, unknown>> = [];
    if (resp.thinking) {
      content.push({
        type: 'thinking',
        thinking: resp.thinking,
        ...(resp.thinkingSignature ? { signature: resp.thinkingSignature } : {}),
      });
    }
    if (resp.text) content.push({ type: 'text', text: resp.text });
    for (const tc of resp.toolCalls) {
      content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: JSON.parse(tc.argumentsJson || '{}') });
    }
    return {
      id: resp.id,
      type: 'message',
      role: 'assistant',
      model: resp.model,
      content,
      stop_reason: resp.stopReason === 'tool_calls' ? 'tool_use' : resp.stopReason === 'max_tokens' ? 'max_tokens' : 'end_turn',
      usage: {
        input_tokens: resp.usage.inputTokens,
        output_tokens: resp.usage.outputTokens,
        cache_read_input_tokens: resp.usage.cacheReadTokens,
        cache_creation_input_tokens: resp.usage.cacheWriteTokens,
      },
    };
  }

  return {
    candidates: [
      {
        content: {
          role: 'model',
          parts: [
            ...(resp.thinking ? [{ thought: true, text: resp.thinking }] : []),
            ...(resp.text ? [{ text: resp.text }] : []),
            ...resp.toolCalls.map((tc) => ({
              functionCall: { name: tc.name, args: JSON.parse(tc.argumentsJson || '{}') },
            })),
          ],
        },
        finishReason: resp.stopReason === 'max_tokens' ? 'MAX_TOKENS' : 'STOP',
      },
    ],
    usageMetadata: {
      promptTokenCount: resp.usage.inputTokens,
      candidatesTokenCount: resp.usage.outputTokens,
      cachedContentTokenCount: resp.usage.cacheReadTokens,
    },
  };
}

function parseDataImageUrl(url: string): { mimeType: string; data: string } | null {
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s.exec(url.trim());
  if (!m || !m[1] || !m[2]) return null;
  return { mimeType: m[1], data: m[2] };
}

function extractOpenAiContentParts(
  content: unknown,
): Array<{ kind: 'text'; text: string } | { kind: 'image'; url: string }> {
  if (typeof content === 'string') {
    return content ? [{ kind: 'text', text: content }] : [];
  }
  if (!Array.isArray(content)) return [];
  const out: Array<{ kind: 'text'; text: string } | { kind: 'image'; url: string }> = [];
  for (const part of content) {
    if (typeof part === 'string') {
      if (part) out.push({ kind: 'text', text: part });
      continue;
    }
    if (!part || typeof part !== 'object') continue;
    const rec = part as Record<string, unknown>;
    if (typeof rec.text === 'string' && rec.text) {
      out.push({ kind: 'text', text: rec.text });
    } else if (rec.type === 'image_url') {
      const urlVal =
        typeof rec.image_url === 'string'
          ? rec.image_url
          : rec.image_url && typeof rec.image_url === 'object' && typeof (rec.image_url as { url?: unknown }).url === 'string'
            ? (rec.image_url as { url: string }).url
            : '';
      if (urlVal) out.push({ kind: 'image', url: urlVal });
    }
  }
  return out;
}

function flattenContentText(content: unknown): string {
  return extractOpenAiContentParts(content)
    .filter((p): p is { kind: 'text'; text: string } => p.kind === 'text')
    .map((p) => p.text)
    .join('\n');
}

/**
 * Translates an incoming OpenAI Chat Completions payload (including tools & tool_calls)
 * into the target upstream wire payload for OpenAI / Anthropic / Gemini proxy bridging.
 */
export function translateOpenAiChatRequestForProtocol(
  protocol: ModelProtocol,
  modelId: string,
  reqBody: Record<string, unknown>,
  stream: boolean,
): Record<string, unknown> {
  if (protocol === 'openai-chat') {
    return {
      ...reqBody,
      model: modelId,
      ...(stream ? { stream: true, stream_options: { include_usage: true } } : { stream: false }),
    };
  }

  const rawMessages = (Array.isArray(reqBody.messages) ? reqBody.messages : []) as Array<Record<string, unknown>>;
  const systemParts: string[] = [];
  const nonSystem: Array<Record<string, unknown>> = [];
  for (const m of rawMessages) {
    if (m.role === 'system' || m.role === 'developer') {
      const t = flattenContentText(m.content);
      if (t) systemParts.push(t);
    } else {
      nonSystem.push(m);
    }
  }
  const systemText = systemParts.join('\n\n');
  const rawTools = (Array.isArray(reqBody.tools) ? reqBody.tools : []) as Array<{
    function?: { name?: string; description?: string; parameters?: Record<string, unknown> };
  }>;

  if (protocol === 'anthropic-messages') {
    const messages = nonSystem.map((m) => {
      if (m.role === 'tool') {
        return {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: String(m.tool_call_id ?? 'call_0'),
              content: flattenContentText(m.content),
            },
          ],
        };
      }
      const blocks: Array<Record<string, unknown>> = [];
      for (const part of extractOpenAiContentParts(m.content)) {
        if (part.kind === 'text') {
          blocks.push({ type: 'text', text: part.text });
        } else {
          const parsedData = parseDataImageUrl(part.url);
          if (parsedData) {
            blocks.push({
              type: 'image',
              source: { type: 'base64', media_type: parsedData.mimeType, data: parsedData.data },
            });
          } else if (/^https?:\/\//i.test(part.url)) {
            blocks.push({ type: 'image', source: { type: 'url', url: part.url } });
          }
        }
      }
      const toolCalls = Array.isArray(m.tool_calls) ? (m.tool_calls as Array<Record<string, unknown>>) : [];
      for (const tc of toolCalls) {
        const fn = (tc.function ?? {}) as Record<string, unknown>;
        let parsedInput: Record<string, unknown> = {};
        try {
          parsedInput = JSON.parse(String(fn.arguments ?? '{}')) as Record<string, unknown>;
        } catch {
          parsedInput = {};
        }
        blocks.push({
          type: 'tool_use',
          id: String(tc.id ?? 'call_0'),
          name: String(fn.name ?? ''),
          input: parsedInput,
        });
      }
      return {
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: blocks.length > 0 ? blocks : [{ type: 'text', text: '' }],
      };
    });
    const tools = rawTools
      .filter((t) => Boolean(t.function?.name))
      .map((t) => ({
        name: t.function!.name!,
        description: t.function?.description ?? '',
        input_schema: t.function?.parameters ?? { type: 'object', properties: {} },
      }));
    const requestedMaxTokens =
      typeof reqBody.max_tokens === 'number'
        ? reqBody.max_tokens
        : typeof reqBody.max_completion_tokens === 'number'
          ? reqBody.max_completion_tokens
          : 8192;
    return {
      model: modelId,
      max_tokens: requestedMaxTokens,
      ...(systemText ? { system: systemText } : {}),
      messages,
      ...(tools.length > 0 ? { tools } : {}),
      ...(typeof reqBody.temperature === 'number' ? { temperature: reqBody.temperature } : {}),
      stream,
    };
  }

  // gemini-native
  const contents = nonSystem.map((m) => {
    const parts: Array<Record<string, unknown>> = [];
    if (m.role === 'tool') {
      parts.push({
        functionResponse: {
          name: String(m.name ?? 'tool'),
          response: { output: flattenContentText(m.content) },
        },
      });
      return { role: 'user', parts };
    }
    for (const part of extractOpenAiContentParts(m.content)) {
      if (part.kind === 'text') {
        parts.push({ text: part.text });
      } else {
        const parsedData = parseDataImageUrl(part.url);
        if (parsedData) {
          parts.push({ inlineData: { mimeType: parsedData.mimeType, data: parsedData.data } });
        } else if (/^https?:\/\//i.test(part.url)) {
          parts.push({ fileData: { fileUri: part.url } });
        }
      }
    }
    const toolCalls = Array.isArray(m.tool_calls) ? (m.tool_calls as Array<Record<string, unknown>>) : [];
    for (const tc of toolCalls) {
      const fn = (tc.function ?? {}) as Record<string, unknown>;
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(String(fn.arguments ?? '{}')) as Record<string, unknown>;
      } catch {
        args = {};
      }
      parts.push({ functionCall: { name: String(fn.name ?? ''), args } });
    }
    return { role: m.role === 'assistant' ? 'model' : 'user', parts: parts.length ? parts : [{ text: '' }] };
  });
  const functionDeclarations = rawTools
    .filter((t) => Boolean(t.function?.name))
    .map((t) => ({
      name: t.function!.name!,
      description: t.function?.description ?? '',
      ...(t.function?.parameters ? { parameters: t.function.parameters } : {}),
    }));
  return {
    ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
    contents,
    ...(functionDeclarations.length > 0 ? { tools: [{ functionDeclarations }] } : {}),
    generationConfig: {
      ...(typeof reqBody.max_tokens === 'number'
        ? { maxOutputTokens: reqBody.max_tokens }
        : typeof reqBody.max_completion_tokens === 'number'
          ? { maxOutputTokens: reqBody.max_completion_tokens }
          : {}),
      ...(typeof reqBody.temperature === 'number' ? { temperature: reqBody.temperature } : {}),
    },
  };
}

/** Re-encodes a canonical stream chunk into an OpenAI `chat.completion.chunk` SSE frame. */
export function encodeOpenAiSseChunk(
  id: string,
  model: string,
  chunk: CanonicalStreamChunk,
  toolCallIdx = 0,
): string | null {
  if (chunk.kind === 'text_delta') {
    return `data: ${JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      model,
      choices: [{ index: 0, delta: { content: chunk.text }, finish_reason: null }],
    })}\n\n`;
  }
  if (chunk.kind === 'thinking_delta') {
    return `data: ${JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      model,
      choices: [{ index: 0, delta: { reasoning_content: chunk.text }, finish_reason: null }],
    })}\n\n`;
  }
  if (chunk.kind === 'tool_call') {
    return `data: ${JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      model,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: toolCallIdx,
                id: chunk.toolCall.id,
                type: 'function',
                function: { name: chunk.toolCall.name, arguments: chunk.toolCall.argumentsJson },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    })}\n\n`;
  }
  if (chunk.kind === 'usage') {
    return `data: ${JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      model,
      choices: [],
      usage: {
        prompt_tokens: chunk.usage.inputTokens,
        completion_tokens: chunk.usage.outputTokens,
        prompt_tokens_details: { cached_tokens: chunk.usage.cacheReadTokens },
      },
    })}\n\n`;
  }
  if (chunk.kind === 'done') {
    return `data: ${JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      model,
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: chunk.stopReason === 'max_tokens' ? 'length' : chunk.stopReason,
        },
      ],
    })}\n\n`;
  }
  return null;
}
