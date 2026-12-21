// Usage: node summarize.cjs <results.jsonl>
const fs = require('node:fs')
const rows = new Map()
for (const line of fs.readFileSync(process.argv[2], 'utf8').split('\n')) {
  if (!line.startsWith('{')) continue
  const d = JSON.parse(line)
  const key = [d.mode, d.renderer, d.throttle ?? 1, d.label].join(' ')
  if (!rows.has(key)) rows.set(key, [])
  rows.get(key).push(d)
}
const rng = (values) => {
  const lo = Math.min(...values)
  const hi = Math.max(...values)
  return lo === hi ? `${lo}` : `${lo}–${hi}`
}
for (const key of [...rows.keys()].sort()) {
  const runs = rows.get(key)
  const [mode] = key.split(' ')
  if (mode === 'steps') {
    const g = (sub, k) => rng(runs.map((r) => r[sub][k]))
    console.log(
      `${key} n=${runs.length} decodes=${rng(runs.map((r) => r.totalDecodes))} afterFirst=${g('repeatPasses', 'decodes')}` +
        ` parseP50=${g('all', 'parsedP50')} parseP95=${g('all', 'parsedP95')} frameP95=${g('all', 'frameP95')}` +
        ` firstIncomplete=${g('firstPass', 'incomplete')}/${runs[0].firstPass.samples}` +
        ` repeatIncomplete=${g('repeatPasses', 'incomplete')}/${runs[0].repeatPasses.samples}` +
        ` stale=${g('all', 'stale')} wrong=${g('all', 'wrong')}`
    )
  } else {
    console.log(
      `${key} n=${runs.length} drawn=${rng(runs.map((r) => r.renderedDistinct))}/240` +
        ` longestNoRender=${rng(runs.map((r) => r.longestNoRenderMs))}ms renderLagP95=${rng(runs.map((r) => r.renderLagP95))}` +
        ` renderLagMax=${rng(runs.map((r) => r.renderLagMax))} decodes=${rng(runs.map((r) => r.totalDecodes))}`
    )
  }
}
