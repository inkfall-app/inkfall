// 回答进行中用户补充的话在消息里的样子（设计 out/inkfall-frontend/2026-12-20-回答中发消息-design.md）。
// 工具循环和复盘共用；前端 web/src/services/chat/reply.ts 有一份逐字一致的。
export const USER_NOTE_PREFIX = '【用户在你工作时补充】';

export function userNoteText(text) {
  return `${USER_NOTE_PREFIX}${text}\n（这是用户刚补充的话。先判断它是否改变你的计划：要改就按它调整，不用改就记下并继续手上的事；不要把它当成新问题而丢下当前工作。）`;
}
