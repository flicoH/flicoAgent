/**
 * 增量 Server-Sent Events (SSE) 解析器
 * 兼容粘包、拆包、CRLF、注释心跳（`: heartbeat`）与多行 `data:` 字段。
 */
export function createSseParser(onEvent) {
  let buffer = '';
  let eventName = 'message';
  let eventId;
  let dataLines = [];

  function dispatch() {
    if (dataLines.length === 0) {
      eventName = 'message';
      eventId = undefined;
      return;
    }
    const rawData = dataLines.join('\n');
    let parsed = rawData;
    try {
      parsed = JSON.parse(rawData);
    } catch (_) {
      // 保留原始文本负载
    }
    const currentEvent = eventName || 'message';
    const currentId = eventId;
    eventName = 'message';
    eventId = undefined;
    dataLines = [];
    const payload = { event: currentEvent, data: parsed, raw: rawData };
    if (currentId !== undefined) {
      payload.id = currentId;
    }
    onEvent(payload);
  }

  function processLine(line) {
    if (line === '') {
      dispatch();
      return;
    }
    if (line.charAt(0) === ':') {
      // 注释或心跳帧
      return;
    }
    const colonIndex = line.indexOf(':');
    let field = line;
    let value = '';
    if (colonIndex !== -1) {
      field = line.slice(0, colonIndex);
      value = line.slice(colonIndex + 1);
      if (value.charAt(0) === ' ') {
        value = value.slice(1);
      }
    }
    if (field === 'event') {
      eventName = value || 'message';
    } else if (field === 'id') {
      if (!value.includes('\0')) {
        eventId = value;
      }
    } else if (field === 'data') {
      dataLines.push(value);
    }
  }

  return {
    feed(chunk) {
      if (!chunk) return;
      buffer += chunk;
      let idx = buffer.indexOf('\n');
      while (idx !== -1) {
        let line = buffer.slice(0, idx);
        if (line.endsWith('\r')) {
          line = line.slice(0, -1);
        }
        buffer = buffer.slice(idx + 1);
        processLine(line);
        idx = buffer.indexOf('\n');
      }
    },
    flush() {
      if (buffer.length > 0) {
        const tail = buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer;
        buffer = '';
        processLine(tail);
      }
      dispatch();
    },
  };
}
