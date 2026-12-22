'use strict'

/**
 * 快照发布器：把逐条 SSE 事件合并成「每 flushMs 最多一条」的总线消息。
 *
 * 一次 build 的 call/phase 事件是四位数，而总线每个目标只有 1000 条就绪队列、
 * TTL 10s 且不持久化。这里只保留最新快照：晚到几秒少几次刷新，但不会缺状态。
 */
function createPublisher(options) {
  const aggregator = options.aggregator
  const emit = options.emit
  const flushMs = Number.isFinite(options.flushMs) ? options.flushMs : 150
  const setTimer = options.setTimer ?? setTimeout
  const clearTimer = options.clearTimer ?? clearTimeout

  let timer = null
  let stopped = false
  let emitted = 0

  function flush() {
    if (timer !== null) {
      clearTimer(timer)
      timer = null
    }
    if (stopped) return
    emit(aggregator.snapshot())
    emitted += 1
  }

  /** 事件进来后调一次；一个窗口内多次调用只会在窗口结束时发一条。 */
  function publish() {
    if (stopped || timer !== null) return
    timer = setTimer(flush, flushMs)
  }

  function flushNow() {
    flush()
  }

  function stop() {
    stopped = true
    if (timer !== null) {
      clearTimer(timer)
      timer = null
    }
  }

  return {
    publish,
    flushNow,
    stop,
    get emitted() {
      return emitted
    },
  }
}

module.exports = { createPublisher }
