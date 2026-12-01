'use strict'

/**
 * 判断作业是不是「这次启动之后才完成」的。
 *
 * storydb serve 的 SSE 每次连上（启动预热、守护进程重启、断线重连）都会先推一份最多
 * 50 条的历史作业快照，快照里全是早就结束的终态作业。副作用——自动打开渲染出的
 * Markdown、把库加进项目列表——只能对本次进程里真正跑完的作业发生，否则每次开应用
 * 都会把上次渲染的产物重新打开一遍，关掉也没用（关窗只是改了工作区，作业历史还在）。
 *
 * 用作业自己的完成时间判断，而不是「这是第几个快照」：快照之间可能夹着实时事件，
 * 重连时也会再推一次快照，只有时间戳能同时覆盖这两种情况。
 */
function completedSince(job, since) {
  const finishedAt = Number(job && job.finishedAt)
  if (!Number.isFinite(finishedAt) || finishedAt <= 0) return false
  return finishedAt >= Number(since)
}

module.exports = { completedSince }
