'use strict';

/**
 * 可插拔事件路由（后续接后台委派 executor 的接入层）。
 *
 * 中转（relay.js）对文本帧做透明转发的同时，会把解析出的事件交给本路由分发：
 *   - direction: 'up'   = 浏览器 -> 上游
 *                'down' = 上游 -> 浏览器
 *   - ctx: { direction, action, data, raw, session, sendUp(obj), sendDown(obj) }
 *     其中 data 为服务器事件的 data 字段（下行）或整条消息（上行，协议里
 *     客户端事件的业务字段在顶层）；session 是 SessionRegistry 里的会话记录。
 *
 * 处理器只做观察/注入，不影响转发本身：转发在 relay 里独立完成，
 * 处理器抛错会被吞掉并记录日志，保证对话链路不被插件拖垮。
 * 后续委派 executor 通过 router.on('session.delegation.created', ...) 等
 * 方式挂接（见 delegation.js 与 README「预留接入点」）。
 */
class EventRouter {
  constructor({ logger = console } = {}) {
    this.logger = logger;
    this.handlers = new Map(); // action -> Set<fn>
    this.anyHandlers = new Set();
  }

  /** 订阅某个具体事件名，如 'session_attached'、'playback.stopped' */
  on(action, handler) {
    if (!this.handlers.has(action)) this.handlers.set(action, new Set());
    this.handlers.get(action).add(handler);
    return () => this.handlers.get(action)?.delete(handler);
  }

  /** 订阅全部事件（日志、统计、会话注册表维护用） */
  onAny(handler) {
    this.anyHandlers.add(handler);
    return () => this.anyHandlers.delete(handler);
  }

  dispatch(ctx) {
    const targets = [];
    for (const fn of this.anyHandlers) targets.push(fn);
    const specific = this.handlers.get(ctx.action);
    if (specific) for (const fn of specific) targets.push(fn);
    for (const fn of targets) {
      try {
        fn(ctx);
      } catch (err) {
        this.logger.error(`[router] handler for "${ctx.action}" failed:`, err);
      }
    }
  }
}

/** 把一条 WS 文本帧解析成 { action, data }；解析失败返回 null。 */
function parseTextFrame(text) {
  try {
    const obj = JSON.parse(text);
    if (!obj || typeof obj.action !== 'string') return null;
    return obj;
  } catch {
    return null;
  }
}

module.exports = { EventRouter, parseTextFrame };
