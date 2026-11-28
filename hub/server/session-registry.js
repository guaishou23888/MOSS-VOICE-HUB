'use strict';

/**
 * 会话注册表：按浏览器连接维护 MOSS 会话状态（session_id、委派模式、最近事件）。
 * 后续委派 executor 需要按 session_id 找回连接发送 conversation.item.create /
 * response.create，就是从这里取（record.ctx 里有 sendUp/sendDown）。
 */
class SessionRegistry {
  constructor() {
    this.records = new Map(); // connId -> record
  }

  create(connId) {
    const record = {
      connId,
      sessionId: null,
      delegation: null,
      createdAt: new Date(),
      lastEventAt: null,
      lastAction: null,
      ctx: null, // relay 注入：{ sendUp, sendDown }
    };
    this.records.set(connId, record);
    return record;
  }

  get(connId) {
    return this.records.get(connId);
  }

  getBySessionId(sessionId) {
    for (const record of this.records.values()) {
      if (record.sessionId === sessionId) return record;
    }
    return undefined;
  }

  remove(connId) {
    this.records.delete(connId);
  }

  /** 由 relay 在每条文本事件时调用，维护会话元信息。 */
  observe(record, direction, message) {
    if (!record || !message) return;
    record.lastEventAt = new Date();
    record.lastAction = message.action;
    if (direction === 'down' && message.action === 'session_attached' && message.data) {
      if (message.data.session_id) record.sessionId = message.data.session_id;
      if (message.data.delegation) record.delegation = message.data.delegation;
    }
  }
}

module.exports = { SessionRegistry };
