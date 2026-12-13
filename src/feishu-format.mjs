export const FEISHU_BODY_LIMIT = 24000;

export const messageBody = (chat, kind, content, uuid) => ({
  receive_id: chat,
  msg_type: kind === 'card' ? 'interactive' : kind,
  content: JSON.stringify(content),
  uuid,
});

export const bodyBytes = body => Buffer.byteLength(JSON.stringify(body), 'utf8');
