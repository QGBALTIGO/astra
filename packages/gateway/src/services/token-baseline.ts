/**
 * Token baseline — Fase 0 (instrumentação apenas, sem cortar nada).
 *
 * Antes de qualquer otimização de tokens (Fase 9 do plano v3) é preciso
 * medir: quanto cada resposta custa, de onde vêm os tokens e quantas
 * chamadas de ferramenta/turnos ela levou. Até aqui, `usageTracker.record`
 * só guardava input/output/total — sem cachedTokens, sem tool calls, sem
 * turnos e sem a composição do contexto.
 *
 * Este módulo constrói o `metadata` que acompanha cada UsageRecord de
 * chat, a partir de valores que o caminho de streaming/legado já tem em
 * mãos. Não altera limites (maxTurns, maxToolCalls, teto de histórico),
 * não liga compaction automática e não muda roteamento. Só registra.
 *
 * Uso:
 * - streaming: `recordStreamUsage` passa `cachedTokens` (já em
 *   `state.lastUsage`), `toolCalls` (state.traceToolCalls.length),
 *   `modelCalls` (state.modelCallCount) e o breakdown do contexto.
 * - legado: `legacy-send` passa os mesmos campos do resultado do agente.
 */

import type { ContextBreakdown } from './agent/agent-context.js';

/** Campos de baseline guardados em UsageRecord.metadata (Fase 0). */
export interface TokenBaselineMetadata {
  /** Marcador de versão do esquema de baseline. */
  baseline: 'fase0';
  /** Permite guardar o objeto em UsageRecord.metadata (Record<string, unknown>). */
  [key: string]: unknown;
  /** Tokens servidos do cache do provedor, quando reportados. */
  cachedTokens?: number;
  /** Nº de chamadas de ferramenta executadas nesta resposta. */
  toolCalls: number;
  /** Nº de chamadas ao modelo (turnos) nesta resposta, quando conhecido. */
  modelCalls?: number;
  /** Composição do contexto no momento da resposta, quando disponível. */
  context?: {
    systemPromptTokens: number;
    messageHistoryTokens: number;
    messageCount: number;
    maxContextTokens: number;
    /** Tokens por seção do system prompt (ex.: Base Prompt, Memórias). */
    sections: Array<{ name: string; tokens: number }>;
  } | null;
}

export interface TokenBaselineInput {
  cachedTokens?: number;
  toolCalls?: number;
  modelCalls?: number;
  contextBreakdown?: ContextBreakdown | null;
}

/**
 * Monta o metadata de baseline. Valores ausentes ficam ausentes (não
 * zero): um campo sem valor significa "não medido", não "zero tokens".
 */
export function buildTokenBaseline(input: TokenBaselineInput): TokenBaselineMetadata {
  const metadata: TokenBaselineMetadata = {
    baseline: 'fase0',
    toolCalls: input.toolCalls ?? 0,
  };
  if (input.cachedTokens !== undefined) {
    metadata.cachedTokens = input.cachedTokens;
  }
  if (input.modelCalls !== undefined) {
    metadata.modelCalls = input.modelCalls;
  }
  if (input.contextBreakdown) {
    metadata.context = {
      systemPromptTokens: input.contextBreakdown.systemPromptTokens,
      messageHistoryTokens: input.contextBreakdown.messageHistoryTokens,
      messageCount: input.contextBreakdown.messageCount,
      maxContextTokens: input.contextBreakdown.maxContextTokens,
      sections: input.contextBreakdown.sections,
    };
  }
  return metadata;
}
