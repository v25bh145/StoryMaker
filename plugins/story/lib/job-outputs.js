'use strict'

const path = require('node:path')

function jobOutputs(job) {
  if (job?.state !== 'succeeded' || !job.result) return []
  const { result } = job
  const createdDb = ['init_story', 'build_text', 'build_video'].includes(job.kind) ||
    (job.kind === 'template' && job.args?.action === 'instantiate')
  const values = [
    ...(Array.isArray(result.files) ? result.files : []),
    result.template_db,
    result.report_path,
    result.out_dir,
    result.new_db_path && result.new_db_path !== job.dbPath ? result.new_db_path : null,
    createdDb ? result.db_path : null,
  ]
  return [...new Set(values.filter((value) => typeof value === 'string' && path.isAbsolute(value)))]
}

module.exports = { jobOutputs }
