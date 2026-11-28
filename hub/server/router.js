'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * 多模型路由器：统一的 OpenAI 兼容接口封装多家 provider，按任务档位（tier）选型。
 *
 * 设计要点（省钱优先）：
 *  - 配置驱动：provider 的 baseURL、模型名、档位顺序都在 router.config.json 里，
 *    改配置即可换模型/换顺序，不改代码。仓库只带 router.config.example.json。
 *  - Key 只从环境变量读：配置里只写环境变量名（apiKeyEnv），绝不写 Key 本身，
 *    配置文件可以安全地进版本库、贴给别人看。
 *  - 选型策略：每个 tier 有一条 provider 优先序（便宜的排前面），路由器取第一个
 *    「配了该 tier 模型且环境变量里有 Key」的 provider。简单活（摘要/分类/改写）
 *    用 tier=cheap，难活才用 tier=strong，避免好模型干廉价活。
 *  - 每次调用（成功或失败）往 logs/usage.jsonl 追加一行，供日后算账：
 *    { ts, task_id, tier, provider, model, input_tokens, output_tokens,
 *      total_tokens, status, error? }（token 数取上游返回的 usage，缺失记 null）。
 *
 * 对外接口：callModel({ tier, messages, taskId?, temperature?, maxTokens? })
 *   -> Promise<{ text, provider, model, tier, usage: { inputTokens, outputTokens, totalTokens } }>
 * 委派通道（delegation.js）与后续 Muse 侧逻辑都经这个接口调模型，不要绕过它
 * 直连各家 API——绕过去用量就记不上账了。
 */

const DEFAULT_CONFIG = {
  providers: {
    deepseek: {
      baseURL: 'https://api.deepseek.com/v1',
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      models: { cheap: 'deepseek-chat', strong: 'deepseek-reasoner' },
    },
    dashscope: {
      baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKeyEnv: 'DASHSCOPE_API_KEY',
      models: { cheap: 'qwen-turbo', strong: 'qwen-max' },
    },
    openai: {
      baseURL: 'https://api.openai.com/v1',
      apiKeyEnv: 'OPENAI_API_KEY',
      models: { cheap: 'gpt-4o-mini', strong: 'gpt-4o' },
    },
  },
  // 每个档位的 provider 优先序：便宜的在前。没有 Key 的会被自动跳过。
  tiers: {
    cheap: ['deepseek', 'dashscope', 'openai'],
    strong: ['openai', 'deepseek', 'dashscope'],
  },
};

function loadRouterConfig(configPath) {
  if (configPath) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.providers) return parsed;
    } catch {
      /* 配置文件不存在/损坏时回落到内置默认（Key 仍只从环境变量读） */
    }
  }
  return DEFAULT_CONFIG;
}

function createModelRouter({
  configPath = null,
  config = null,
  env = process.env,
  fetchImpl = null,
  usageLogPath = null,
  logger = console,
} = {}) {
  const cfg = config || loadRouterConfig(configPath);
  const doFetch = fetchImpl || ((...args) => fetch(...args));

  /**
   * 按档位解析出有序候选 [{ provider, model, baseURL, apiKey }]：
   * 只保留「配了该 tier 模型」且「环境变量里有 Key」的 provider。
   */
  function resolveCandidates(tier) {
    const order = (cfg.tiers && cfg.tiers[tier]) || Object.keys(cfg.providers || {});
    const out = [];
    for (const name of order) {
      const p = (cfg.providers || {})[name];
      if (!p || !p.models || !p.models[tier]) continue;
      const apiKey = p.apiKeyEnv ? env[p.apiKeyEnv] : '';
      if (!apiKey) continue;
      out.push({ provider: name, model: p.models[tier], baseURL: p.baseURL, apiKey });
    }
    return out;
  }

  function appendUsage(line) {
    if (!usageLogPath) return;
    try {
      fs.mkdirSync(path.dirname(usageLogPath), { recursive: true });
      fs.appendFileSync(usageLogPath, JSON.stringify(line) + '\n', 'utf8');
    } catch (err) {
      logger.error('[router] 写 usage 日志失败:', err.message);
    }
  }

  async function callModel({ tier = 'cheap', messages, taskId = null, temperature, maxTokens } = {}) {
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new Error('callModel: messages 不能为空');
    }
    const candidates = resolveCandidates(tier);
    if (candidates.length === 0) {
      const err = new Error(
        `callModel: tier=${tier} 没有可用 provider（检查 router.config.json 与对应 API Key 环境变量）`
      );
      err.code = 'no_provider_available';
      throw err;
    }
    const target = candidates[0];
    const url = `${target.baseURL.replace(/\/+$/, '')}/chat/completions`;
    const body = { model: target.model, messages };
    if (temperature !== undefined) body.temperature = temperature;
    if (maxTokens !== undefined) body.max_tokens = maxTokens;

    const baseLine = {
      ts: new Date().toISOString(),
      task_id: taskId,
      tier,
      provider: target.provider,
      model: target.model,
    };
    try {
      const res = await doFetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${target.apiKey}`,
        },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const detail = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
        throw new Error(`上游 HTTP ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`);
      }
      const json = await res.json();
      const text = json?.choices?.[0]?.message?.content ?? '';
      const usage = {
        inputTokens: json?.usage?.prompt_tokens ?? null,
        outputTokens: json?.usage?.completion_tokens ?? null,
        totalTokens: json?.usage?.total_tokens ?? null,
      };
      appendUsage({
        ...baseLine,
        input_tokens: usage.inputTokens,
        output_tokens: usage.outputTokens,
        total_tokens: usage.totalTokens,
        status: 'ok',
      });
      return { text, provider: target.provider, model: target.model, tier, usage };
    } catch (err) {
      appendUsage({
        ...baseLine,
        input_tokens: null,
        output_tokens: null,
        total_tokens: null,
        status: 'error',
        error: String(err.message || err).slice(0, 300),
      });
      throw err;
    }
  }

  return { callModel, resolveCandidates, config: cfg };
}

module.exports = { createModelRouter, loadRouterConfig, DEFAULT_CONFIG };
